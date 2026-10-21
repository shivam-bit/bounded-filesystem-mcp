import { createReadStream } from "fs";
import { StringDecoder } from "string_decoder";
import { validatePath } from "./lib.js";

// "Characters" throughout are UTF-16 code units, i.e. JavaScript string length.

export const DEFAULT_MAX_RESULT_CHARS = 50_000;
export const DEFAULT_MAX_MEDIA_BYTES = 5 * 1024 * 1024;

export interface Limits {
  maxResultChars: number;
  maxMediaBytes: number;
}

export interface ServerArgs {
  directories: string[];
  limits: Limits;
}

const LIMIT_OPTIONS = {
  "--max-result-chars": { key: "maxResultChars", env: "BOUNDED_FS_MAX_RESULT_CHARS" },
  "--max-media-bytes": { key: "maxMediaBytes", env: "BOUNDED_FS_MAX_MEDIA_BYTES" },
} as const;

type LimitFlag = keyof typeof LIMIT_OPTIONS;

function parsePositiveInteger(raw: string, source: string): number {
  if (!/^\d+$/.test(raw.trim()) || Number(raw) < 1 || !Number.isSafeInteger(Number(raw))) {
    throw new Error(`${source} must be a positive integer, got "${raw}"`);
  }
  return Number(raw);
}

// Flags win over environment variables, which win over the defaults.
export function parseServerArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): ServerArgs {
  const limits: Limits = {
    maxResultChars: DEFAULT_MAX_RESULT_CHARS,
    maxMediaBytes: DEFAULT_MAX_MEDIA_BYTES,
  };
  for (const { key, env: envName } of Object.values(LIMIT_OPTIONS)) {
    const value = env[envName];
    if (value !== undefined && value !== "") {
      limits[key] = parsePositiveInteger(value, envName);
    }
  }

  const directories: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [name, inlineValue] = arg.split(/=(.*)/s, 2);
    if (Object.hasOwn(LIMIT_OPTIONS, name)) {
      const value = inlineValue ?? argv[++i];
      if (value === undefined) {
        throw new Error(`${name} needs a value`);
      }
      limits[LIMIT_OPTIONS[name as LimitFlag].key] = parsePositiveInteger(value, name);
    } else {
      directories.push(arg);
    }
  }
  return { directories, limits };
}

const formatCount = (n: number) => n.toLocaleString("en-US");

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function splitsSurrogatePair(text: string, index: number): boolean {
  return index > 0 && index < text.length &&
    isHighSurrogate(text.charCodeAt(index - 1)) && isLowSurrogate(text.charCodeAt(index));
}

export function pagingNotice(start: number, end: number, total: number): string {
  return `[Result truncated: showing characters ${formatCount(start + 1)}-${formatCount(end)} of ${formatCount(total)}. ` +
    `Call again with offset=${end} to continue.]`;
}

export function narrowingNotice(end: number, total: number, hint: string, detail = ""): string {
  return `[Result truncated: showing characters 1-${formatCount(end)} of ${formatCount(total)}. ` +
    `${detail}To see the rest, narrow the request: ${hint}.]`;
}

// Where to cut `text` so that at most `maxChars` characters stay and no surrogate pair is split.
export function cutIndex(text: string, maxChars: number): number {
  if (text.length <= maxChars) {
    return text.length;
  }
  if (!splitsSurrogatePair(text, maxChars)) {
    return maxChars;
  }
  return maxChars > 1 ? maxChars - 1 : maxChars + 1;
}

// Caps a result from a tool that cannot page. `hint` names the parameters that narrow the request.
export function capText(text: string, maxChars: number, hint: string, detail = ""): string {
  const end = cutIndex(text, maxChars);
  if (end === text.length) {
    return text;
  }
  return `${text.slice(0, end)}\n${narrowingNotice(end, text.length, hint, detail)}`;
}

export interface TextWindow {
  text: string;
  start: number;
  end: number;
  total: number;
}

// Streams the file once, keeping only the requested window in memory, and counts its total length.
// A window edge that would split a surrogate pair moves so the pair stays whole: the start moves
// back to include it, the end moves back to leave it for the next window (or forward when the
// window would otherwise be empty, so paging always advances).
export async function readTextWindow(filePath: string, offset: number, limit: number): Promise<TextWindow> {
  const keepFrom = Math.max(0, offset - 1);
  const keepTo = offset + limit + 1;
  const decoder = new StringDecoder("utf8");
  const kept: string[] = [];
  let position = 0;

  const keep = (chunk: string) => {
    const from = Math.max(keepFrom, position);
    const to = Math.min(keepTo, position + chunk.length);
    if (from < to) {
      kept.push(chunk.slice(from - position, to - position));
    }
    position += chunk.length;
  };

  for await (const chunk of createReadStream(filePath, { highWaterMark: 64 * 1024 })) {
    keep(decoder.write(chunk as Buffer));
  }
  keep(decoder.end());

  const total = position;
  if (offset > total) {
    throw new Error(`offset ${offset} is past the end of the file, which has ${formatCount(total)} characters`);
  }

  const region = kept.join("");
  let start = offset;
  if (splitsSurrogatePair(region, start - keepFrom)) {
    start -= 1;
  }
  let end = Math.min(start + limit, total);
  if (splitsSurrogatePair(region, end - keepFrom)) {
    end = end - 1 > start ? end - 1 : end + 1;
  }
  return { text: region.slice(start - keepFrom, end - keepFrom), start, end, total };
}

export function windowResult(window: TextWindow): string {
  if (window.end >= window.total) {
    return window.text;
  }
  return `${window.text}\n${pagingNotice(window.start, window.end, window.total)}`;
}

export type MultiFileEntry =
  | { path: string; window: TextWindow }
  | { path: string; error: string };

const ENTRY_SEPARATOR = "\n---\n";

function entryText(entry: MultiFileEntry): { shown: string; fullLength: number } {
  if ("error" in entry) {
    const text = `${entry.path}: Error - ${entry.error}`;
    return { shown: text, fullLength: text.length };
  }
  const header = `${entry.path}:\n`;
  const complete = entry.window.end >= entry.window.total;
  return {
    shown: header + entry.window.text + (complete ? "\n" : ""),
    fullLength: header.length + entry.window.total + 1,
  };
}

// Joins entries the way upstream's read_multiple_files does, capped as a whole. Entries may hold
// only the start of a file's text, as long as each one holds at least as much as can still fit.
export function joinMultipleFiles(entries: MultiFileEntry[], maxChars: number): string {
  const parts = entries.map(entryText);
  const joined = parts.map((p) => p.shown).join(ENTRY_SEPARATOR);
  const total = parts.reduce((sum, p) => sum + p.fullLength, 0) + ENTRY_SEPARATOR.length * Math.max(0, parts.length - 1);
  if (total <= maxChars) {
    return joined;
  }

  const end = cutIndex(joined, maxChars);
  let entryEnd = 0;
  let complete = 0;
  for (const [i, part] of parts.entries()) {
    entryEnd += (i > 0 ? ENTRY_SEPARATOR.length : 0) + part.fullLength;
    if (entryEnd > end) break;
    complete++;
  }
  const detail = `${complete} of ${entries.length} requested files were included in full. `;
  const hint = "pass fewer paths, or read the remaining files one at a time with read_text_file using offset";
  return `${joined.slice(0, end)}\n${narrowingNotice(end, total, hint, detail)}`;
}

// Reads the files in order, each only as far as the cap can still show, then joins them.
export async function readMultipleFiles(paths: string[], maxChars: number): Promise<string> {
  const entries: MultiFileEntry[] = [];
  let used = 0;
  for (const filePath of paths) {
    if (entries.length > 0) {
      used += ENTRY_SEPARATOR.length;
    }
    try {
      const validPath = await validatePath(filePath);
      const header = `${filePath}:\n`;
      const room = Math.max(0, maxChars - used - header.length);
      const window = await readTextWindow(validPath, 0, room + 1);
      entries.push({ path: filePath, window });
      used += header.length + window.total + 1;
    } catch (error) {
      const entry = { path: filePath, error: error instanceof Error ? error.message : String(error) };
      entries.push(entry);
      used += entryText(entry).fullLength;
    }
  }
  return joinMultipleFiles(entries, maxChars);
}
