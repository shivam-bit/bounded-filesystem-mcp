import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const distEntry = path.resolve(here, "../dist/index.js");
const SCRATCH = "/private/tmp/claude-501/-Users-shivam--superset-worktrees-bounded-filesystem-mcp-shore-ankle-339068b5/e84d338a-17b0-4ebe-a37c-c0a094182628/scratchpad";
const CAP = 50_000;
const MEDIA_CAP = 5_242_880;

const baseCommand = process.env.LIVE_CHECK_CMD
  ? JSON.parse(process.env.LIVE_CHECK_CMD)
  : [process.execPath, distEntry];
const only = process.env.LIVE_CHECK_ONLY
  ? new Set(process.env.LIVE_CHECK_ONLY.split(",").map((s) => s.trim()))
  : null;

const fmt = (n) => n.toLocaleString("en-US");
const num = (s) => Number(s.replace(/,/g, ""));
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const PAGING_RE = /\n\[Result truncated: showing characters ([\d,]+)-([\d,]+) of ([\d,]+)\. Call again with offset=(\d+) to continue\.\]$/;
const NARROW_RE = /\n\[Result truncated: showing characters 1-([\d,]+) of ([\d,]+)\. (?:(\d+) of (\d+) requested files were included in full\. )?To see the rest, narrow the request: ([^\]]+)\.\]$/;

const pagingNotice = (start, end, total) =>
  `[Result truncated: showing characters ${fmt(start + 1)}-${fmt(end)} of ${fmt(total)}. Call again with offset=${end} to continue.]`;

const samples = {};

async function connect(flags, dir, env = {}) {
  const [command, ...baseArgs] = baseCommand;
  const client = new Client({ name: "live-check", version: "0.0.0" });
  const transport = new StdioClientTransport({
    command,
    args: [...baseArgs, ...flags, ...(Array.isArray(dir) ? dir : [dir])],
    env,
    stderr: "ignore",
  });
  await client.connect(transport);
  return client;
}

async function call(client, name, args) {
  try {
    return await client.callTool({ name, arguments: args });
  } catch (error) {
    return { isError: true, content: [{ type: "text", text: `THROWN: ${error.message}` }] };
  }
}

const textOf = (r) => r.content?.map((c) => c.text ?? "").join("") ?? "";

function makeCtx() {
  const failures = [];
  return {
    failures,
    ok(cond, msg) {
      if (!cond) failures.push(msg);
      return cond;
    },
  };
}

function checkSameStructured(ctx, r, label) {
  ctx.ok(r.structuredContent === undefined, `${label}: structuredContent present`);
}

const ascii = (n) => "abcdefghij0123456789\n".repeat(Math.ceil(n / 21)).slice(0, n);

async function writeFile(p, content) {
  await fs.writeFile(p, content);
  return Buffer.from(content);
}

async function pageAll(ctx, client, tool, filePath, original, label) {
  const fileBytes = Buffer.from(original, "utf8");
  const total = original.length;
  const parts = [];
  let offset = 0;
  let windows = 0;
  let sample;
  for (;;) {
    if (++windows > Math.ceil(total / (CAP - 1)) + 3) {
      ctx.ok(false, `${label}: paging did not terminate`);
      return;
    }
    const r = await call(client, tool, offset ? { path: filePath, offset } : { path: filePath });
    if (r.isError) {
      ctx.ok(false, `${label}: error at offset ${offset}: ${textOf(r).slice(0, 200)}`);
      return;
    }
    const t = textOf(r);
    checkSameStructured(ctx, r, `${label}@${offset}`);
    const m = PAGING_RE.exec(t);
    if (!m) {
      ctx.ok(!t.includes("[Result truncated"), `${label}@${offset}: stray notice without valid format`);
      ctx.ok(t.length <= CAP, `${label}@${offset}: final window longer than cap (${t.length})`);
      ctx.ok(!LONE_SURROGATE.test(t), `${label}@${offset}: lone surrogate in final window`);
      ctx.ok(offset + t.length === total, `${label}: final window ends at ${offset + t.length}, expected ${total}`);
      parts.push(t);
      break;
    }
    const body = t.slice(0, m.index);
    sample ??= m[0].slice(1);
    ctx.ok(!LONE_SURROGATE.test(body), `${label}@${offset}: lone surrogate in window`);
    ctx.ok(body.length <= CAP && body.length >= CAP - 1, `${label}@${offset}: window length ${body.length}`);
    const expected = pagingNotice(offset, offset + body.length, total);
    ctx.ok(m[0].slice(1) === expected, `${label}@${offset}: notice "${m[0].slice(1)}" expected "${expected}"`);
    ctx.ok(t.length === body.length + ("\n" + expected).length, `${label}@${offset}: length mismatch`);
    if (!/[^\x00-\x7f]/.test(original)) {
      ctx.ok(body.length === CAP, `${label}@${offset}: ASCII window is ${body.length}, expected ${CAP}`);
    }
    parts.push(body);
    const next = num(m[4]);
    if (!ctx.ok(next === offset + body.length && next > offset, `${label}@${offset}: next offset ${next} does not follow window`)) return;
    offset = next;
  }
  const joined = parts.join("");
  ctx.ok(Buffer.from(joined, "utf8").equals(fileBytes), `${label}: reassembled text (${joined.length} chars) differs from file (${total} chars)`);
  return { windows, sample };
}

function checkNarrow(ctx, r, label, { total, files } = {}) {
  ctx.ok(!r.isError, `${label}: isError ${textOf(r).slice(0, 200)}`);
  const t = textOf(r);
  checkSameStructured(ctx, r, label);
  const m = NARROW_RE.exec(t);
  if (!ctx.ok(m, `${label}: no narrowing notice at end (len ${t.length})`)) return null;
  const body = t.slice(0, m.index);
  ctx.ok(!LONE_SURROGATE.test(body), `${label}: lone surrogate`);
  ctx.ok(num(m[1]) === body.length, `${label}: notice end ${m[1]} but body is ${body.length}`);
  ctx.ok(body.length <= CAP && body.length >= CAP - 1, `${label}: body length ${body.length}`);
  ctx.ok(t.length === body.length + m[0].length, `${label}: length arithmetic`);
  if (total !== undefined) ctx.ok(num(m[2]) === total, `${label}: total ${m[2]}, expected ${fmt(total)}`);
  else ctx.ok(num(m[2]) > CAP, `${label}: total ${m[2]} not above cap`);
  if (files) {
    ctx.ok(m[3] === String(files.k) && m[4] === String(files.of), `${label}: files "${m[3]} of ${m[4]}", expected "${files.k} of ${files.of}"`);
  } else {
    ctx.ok(m[3] === undefined, `${label}: unexpected files clause`);
  }
  return m[0].slice(1);
}

async function mkRoot() {
  await fs.mkdir(SCRATCH, { recursive: true });
  const root = await fs.realpath(await fs.mkdtemp(path.join(SCRATCH, "live-")));
  const allowed = path.join(root, "allowed");
  const outside = path.join(root, "outside");
  await fs.mkdir(allowed);
  await fs.mkdir(outside);
  return { root, allowed, outside };
}

async function main() {
  const { root, allowed, outside } = await mkRoot();
  const main = await connect([], allowed);
  const results = [];

  const checks = [
    ["1", "small text file unchanged", async (ctx) => {
      const p = path.join(allowed, "small.txt");
      const content = "hello\nworld\n";
      await writeFile(p, content);
      for (const tool of ["read_text_file", "read_file"]) {
        const r = await call(main, tool, { path: p });
        ctx.ok(!r.isError && textOf(r) === content, `${tool}: got ${JSON.stringify(textOf(r)).slice(0, 100)}`);
        checkSameStructured(ctx, r, tool);
      }
    }],
    ["2", "exactly 50,000 chars unchanged", async (ctx) => {
      const p = path.join(allowed, "exact.txt");
      const content = ascii(CAP);
      await writeFile(p, content);
      for (const tool of ["read_text_file", "read_file"]) {
        const r = await call(main, tool, { path: p });
        ctx.ok(!r.isError && textOf(r) === content, `${tool}: length ${textOf(r).length}, notice? ${textOf(r).includes("[Result")}`);
        checkSameStructured(ctx, r, tool);
      }
    }],
    ["3", "50,001 and ~1.2M chars paged and reassembled", async (ctx) => {
      for (const n of [CAP + 1, 1_200_000]) {
        const p = path.join(allowed, `big-${n}.txt`);
        const content = ascii(n);
        await writeFile(p, content);
        for (const tool of ["read_text_file", "read_file"]) {
          const res = await pageAll(ctx, main, tool, p, content, `${tool}/${n}`);
          if (res) {
            ctx.ok(res.windows === Math.ceil(n / CAP), `${tool}/${n}: ${res.windows} windows, expected ${Math.ceil(n / CAP)}`);
            if (n === 1_200_000 && tool === "read_text_file") samples.paging = res.sample;
          }
        }
      }
      const content = ascii(1_200_000);
      const r = await call(main, "read_text_file", { path: path.join(allowed, "big-1200000.txt") });
      const t = textOf(r);
      const expected = pagingNotice(0, CAP, content.length);
      ctx.ok(t.length === CAP + ("\n" + expected).length && t.endsWith("\n" + expected), `first window length ${t.length}`);
      ctx.ok(expected === "[Result truncated: showing characters 1-50,000 of 1,200,000. Call again with offset=50000 to continue.]", "format self-check");
    }],
    ["4", "multi-byte and emoji windows", async (ctx) => {
      const edge = "a".repeat(CAP - 1) + "😀" + "b".repeat(CAP - 1) + "😀中é".repeat(5000);
      const mixes = [];
      for (const prefix of ["", "a", "ab", "abc"]) {
        mixes.push(prefix + "é中😀".repeat(50_000));
      }
      const files = [["edge", edge], ...mixes.map((c, i) => [`mix${i}`, c])];
      for (const [name, content] of files) {
        const p = path.join(allowed, `${name}.txt`);
        await writeFile(p, content);
        const res = await pageAll(ctx, main, "read_text_file", p, content, `${name}(${content.length})`);
        if (name === "edge" && res) {
          const r = await call(main, "read_text_file", { path: p });
          const m = PAGING_RE.exec(textOf(r));
          ctx.ok(m && num(m[2]) === CAP - 1 && num(m[4]) === CAP - 1, `edge: first window should end at 49,999, got ${m?.[2]}`);
          const r2 = await call(main, "read_text_file", { path: p, offset: CAP });
          ctx.ok(!r2.isError && !LONE_SURROGATE.test(textOf(r2)), `edge: offset 50000 (mid-pair) lone surrogate or error: ${textOf(r2).slice(0, 80)}`);
        }
      }
    }],
    ["5", "single-line ~3MB JSON", async (ctx) => {
      const items = [];
      for (let i = 0; items.length < 30_000; i++) {
        items.push({ id: i, name: `item-${i}-é中😀`, tags: ["a", "b", "😀"], v: i * 1.5 });
      }
      let content = JSON.stringify(items);
      while (content.length < 3_000_000) content += JSON.stringify(items.slice(0, 1000));
      ctx.ok(!content.includes("\n"), "setup: single line");
      const p = path.join(allowed, "min.json");
      await writeFile(p, content);
      await pageAll(ctx, main, "read_text_file", p, content, `json(${content.length})`);
    }],
    ["6", "head/tail and rejected combinations", async (ctx) => {
      const lines = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`);
      const p = path.join(allowed, "lines.txt");
      await writeFile(p, lines.join("\n"));
      const head = await call(main, "read_text_file", { path: p, head: 3 });
      ctx.ok(textOf(head) === lines.slice(0, 3).join("\n"), `head: ${JSON.stringify(textOf(head))}`);
      const tail = await call(main, "read_text_file", { path: p, tail: 3 });
      ctx.ok(textOf(tail) === lines.slice(-3).join("\n"), `tail: ${JSON.stringify(textOf(tail))}`);
      const ho = await call(main, "read_text_file", { path: p, head: 3, offset: 10 });
      ctx.ok(ho.isError === true && /head or tail with offset or limit/.test(textOf(ho)), `head+offset: ${ho.isError} ${textOf(ho).slice(0, 150)}`);
      const tl = await call(main, "read_text_file", { path: p, tail: 3, limit: 10 });
      ctx.ok(tl.isError === true && /head or tail with offset or limit/.test(textOf(tl)), `tail+limit: ${tl.isError} ${textOf(tl).slice(0, 150)}`);
      const ht = await call(main, "read_text_file", { path: p, head: 3, tail: 3 });
      ctx.ok(ht.isError === true && /both head and tail/.test(textOf(ht)), `head+tail: ${ht.isError} ${textOf(ht).slice(0, 150)}`);
    }],
    ["7", "read_multiple_files capped", async (ctx) => {
      const dir = path.join(allowed, "multi");
      await fs.mkdir(dir);
      const paths = [];
      const contents = [];
      for (let i = 0; i < 5; i++) {
        const p = path.join(dir, `f${i}.txt`);
        const c = String(i).repeat(20_000);
        await writeFile(p, c);
        paths.push(p);
        contents.push(c);
      }
      const entries = paths.map((p, i) => `${p}:\n${contents[i]}\n`);
      const full = entries.join("\n---\n");
      let end = 0;
      let k = 0;
      entries.forEach((e, i) => {
        end += (i ? 5 : 0) + e.length;
        if (end <= CAP) k++;
      });
      const r = await call(main, "read_multiple_files", { paths });
      const notice = checkNarrow(ctx, r, "multi", { total: full.length, files: { k, of: 5 } });
      ctx.ok(textOf(r).startsWith(full.slice(0, CAP)), "multi: body is not the first 50,000 chars of upstream join");
      ctx.ok(textOf(r).length === CAP + 1 + (notice?.length ?? 0), `multi: length ${textOf(r).length}`);
      if (notice) samples.multi = notice;

      const small = await call(main, "read_multiple_files", { paths: [paths[0].replace("f0", "f0"), path.join(dir, "missing.txt")].slice(0, 1) });
      ctx.ok(!small.isError && textOf(small).length > 0, "multi: single file call failed");
    }],
    ["8", "directory_tree, search_files, list_directory capped", async (ctx) => {
      const tree = path.join(allowed, "tree");
      for (let a = 0; a < 5; a++) {
        for (let b = 0; b < 20; b++) {
          const d = path.join(tree, `group-${a}`, `sub-directory-${b}`);
          await fs.mkdir(d, { recursive: true });
          await Promise.all(Array.from({ length: 40 }, (_, c) => fs.writeFile(path.join(d, `file-number-${c}.txt`), "")));
        }
      }
      const dt = await call(main, "directory_tree", { path: tree });
      const n1 = checkNarrow(ctx, dt, "directory_tree");
      const sf = await call(main, "search_files", { path: tree, pattern: "**/*" });
      const n2 = checkNarrow(ctx, sf, "search_files");

      const flat = path.join(allowed, "flat");
      await fs.mkdir(flat);
      const names = Array.from({ length: 5000 }, (_, i) => `entry-${String(i).padStart(5, "0")}.dat`);
      await Promise.all(names.map((n) => fs.writeFile(path.join(flat, n), "")));
      const totalLen = names.reduce((s, n) => s + `[FILE] ${n}`.length, 0) + (names.length - 1);
      const ld = await call(main, "list_directory", { path: flat });
      const n3 = checkNarrow(ctx, ld, "list_directory", { total: totalLen });
      const lds = await call(main, "list_directory_with_sizes", { path: flat });
      checkNarrow(ctx, lds, "list_directory_with_sizes");
      if (n1 || n2 || n3) samples.narrow = n3 ?? n2 ?? n1;
      samples.narrowAll = [n1, n2, n3];
    }],
    ["9", "read_media_file limit", async (ctx) => {
      const big = path.join(allowed, "big.png");
      const bigSize = 6 * 1024 * 1024;
      await fs.writeFile(big, Buffer.alloc(bigSize, 7));
      const t0 = Date.now();
      const r = await call(main, "read_media_file", { path: big });
      const ms = Date.now() - t0;
      const t = textOf(r);
      ctx.ok(r.isError === true, "6MB png: not isError");
      ctx.ok(t.includes(fmt(bigSize)) && t.includes(fmt(MEDIA_CAP)), `6MB png message lacks size/limit: ${t.slice(0, 200)}`);
      ctx.ok(t.length < 500, "6MB png: response unexpectedly large");
      samples.mediaTimeMs = ms;
      samples.mediaError = t;

      const small = path.join(allowed, "one.png");
      const bytes = Buffer.alloc(1024 * 1024);
      for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + 7) & 0xff;
      await fs.writeFile(small, bytes);
      const ok = await call(main, "read_media_file", { path: small });
      const item = ok.content?.[0];
      ctx.ok(!ok.isError && item?.type === "image" && item?.mimeType === "image/png", `1MB png: ${ok.isError} ${item?.type} ${item?.mimeType}`);
      ctx.ok(item?.data?.length === Math.ceil(bytes.length / 3) * 4, `1MB png: data length ${item?.data?.length}`);
      ctx.ok(item?.data === bytes.toString("base64"), "1MB png: base64 differs");
      ctx.ok(ok.structuredContent === undefined, "1MB png: structuredContent present");
    }],
    ["10", "outside paths and symlinks rejected", async (ctx) => {
      const secret = path.join(outside, "secret.txt");
      await fs.writeFile(secret, "secret");
      await fs.symlink(secret, path.join(allowed, "link-file"));
      await fs.symlink(outside, path.join(allowed, "link-dir"));
      const sibling = allowed + "-evil";
      await fs.mkdir(sibling);
      await fs.writeFile(path.join(sibling, "x.txt"), "x");
      const attempts = [
        ["read_text_file", { path: secret }],
        ["read_text_file", { path: path.join(allowed, "..", "outside", "secret.txt") }],
        ["read_text_file", { path: path.join(sibling, "x.txt") }],
        ["read_text_file", { path: path.join(allowed, "link-file") }],
        ["read_text_file", { path: path.join(allowed, "link-dir", "secret.txt") }],
        ["list_directory", { path: path.join(allowed, "link-dir") }],
        ["list_directory", { path: outside }],
        ["read_multiple_files", { paths: [secret] }],
        ["write_file", { path: path.join(outside, "new.txt"), content: "x" }],
        ["write_file", { path: path.join(allowed, "link-dir", "new.txt"), content: "x" }],
      ];
      for (const [tool, args] of attempts) {
        const r = await call(main, tool, args);
        const t = textOf(r);
        const reason = tool === "write_file" ? /Access denied|Parent directory does not exist/ : /Access denied/;
        const rejected = tool === "read_multiple_files" ? reason.test(t) : r.isError && reason.test(t);
        ctx.ok(rejected && !t.includes("secret\n") && t !== "secret", `${tool} ${JSON.stringify(args).slice(-80)}: not rejected: ${t.slice(0, 120)}`);
      }
      const leaked = await fs.readdir(outside);
      ctx.ok(!leaked.includes("new.txt"), "write outside created a file");
    }],
    ["11", "flags and env override limits", async (ctx) => {
      const dir = path.join(root, "limits");
      await fs.mkdir(dir);
      const text = path.join(dir, "t.txt");
      await fs.writeFile(text, ascii(1500));
      const png = path.join(dir, "m.png");
      await fs.writeFile(png, Buffer.alloc(2000, 1));

      const textCase = async (label, flags, env, cap) => {
        const c = await connect(flags, dir, env);
        try {
          const r = await call(c, "read_text_file", { path: text });
          const t = textOf(r);
          if (cap >= 1500) {
            ctx.ok(t === ascii(1500), `${label}: expected unchanged, got ${t.length} chars`);
          } else {
            const exp = pagingNotice(0, cap, 1500);
            ctx.ok(t.length === cap + 1 + exp.length && t.endsWith("\n" + exp), `${label}: length ${t.length}, tail ${JSON.stringify(t.slice(-120))}`);
          }
        } finally {
          await c.close();
        }
      };
      await textCase("flag 1000", ["--max-result-chars", "1000"], {}, 1000);
      await textCase("flag=1000", ["--max-result-chars=1000"], {}, 1000);
      await textCase("env 2000 (file 1500)", [], { BOUNDED_FS_MAX_RESULT_CHARS: "2000" }, 2000);
      await textCase("env 1000", [], { BOUNDED_FS_MAX_RESULT_CHARS: "1000" }, 1000);
      await textCase("env 2000 + flag 1000", ["--max-result-chars", "1000"], { BOUNDED_FS_MAX_RESULT_CHARS: "2000" }, 1000);
      await textCase("env 1000 + flag 100000", ["--max-result-chars", "100000"], { BOUNDED_FS_MAX_RESULT_CHARS: "1000" }, 100000);

      const mediaCase = async (label, flags, env, limit) => {
        const c = await connect(flags, dir, env);
        try {
          const r = await call(c, "read_media_file", { path: png });
          if (limit < 2000) {
            ctx.ok(r.isError === true && textOf(r).includes(fmt(limit)) && textOf(r).includes("2,000"), `${label}: ${r.isError} ${textOf(r).slice(0, 160)}`);
          } else {
            ctx.ok(!r.isError && r.content?.[0]?.type === "image", `${label}: ${r.isError} ${textOf(r).slice(0, 160)}`);
          }
          const tools = await c.listTools();
          const d = tools.tools.find((x) => x.name === "read_media_file").description;
          ctx.ok(d.includes(fmt(limit)), `${label}: description lacks ${fmt(limit)}`);
        } finally {
          await c.close();
        }
      };
      await mediaCase("media flag 1000", ["--max-media-bytes", "1000"], {}, 1000);
      await mediaCase("media env 1500", [], { BOUNDED_FS_MAX_MEDIA_BYTES: "1500" }, 1500);
      await mediaCase("media env 100000 + flag 1000", ["--max-media-bytes", "1000"], { BOUNDED_FS_MAX_MEDIA_BYTES: "100000" }, 1000);
      await mediaCase("media env 1000 + flag 100000", ["--max-media-bytes", "100000"], { BOUNDED_FS_MAX_MEDIA_BYTES: "1000" }, 100000);
    }],
    ["12", "tool descriptions and serverInfo", async (ctx) => {
      const { tools } = await main.listTools();
      const by = Object.fromEntries(tools.map((t) => [t.name, t.description ?? ""]));
      for (const name of ["read_text_file", "read_file", "read_multiple_files"]) {
        ctx.ok(by[name]?.includes("50,000"), `${name}: description lacks 50,000`);
      }
      ctx.ok(by.read_media_file?.includes("5,242,880"), "read_media_file: description lacks 5,242,880");
      for (const t of tools) ctx.ok(t.outputSchema === undefined, `${t.name}: has outputSchema`);
      const info = main.getServerVersion();
      ctx.ok(info?.name === "bounded-filesystem", `server name ${info?.name}`);
      ctx.ok(info?.version === "0.1.0", `server version ${info?.version}`);
    }],
  ];

  let failed = 0;
  for (const [id, name, fn] of checks) {
    if (only && !only.has(id)) continue;
    const ctx = makeCtx();
    try {
      await fn(ctx);
    } catch (error) {
      ctx.failures.push(`exception: ${error.stack?.split("\n").slice(0, 3).join(" | ")}`);
    }
    if (ctx.failures.length) {
      failed++;
      const shown = ctx.failures.slice(0, 4).map((f) => (f.length > 400 ? f.slice(0, 400) + "..." : f));
      console.log(`FAIL ${id} ${name}: ${shown.join(" ;; ")}${ctx.failures.length > 4 ? ` (+${ctx.failures.length - 4} more)` : ""}`);
    } else {
      console.log(`PASS ${id} ${name}`);
    }
    results.push(id);
  }

  await main.close();
  await fs.rm(root, { recursive: true, force: true });

  if (samples.paging) console.log(`SAMPLE paging: ${samples.paging}`);
  if (samples.narrowAll) samples.narrowAll.filter(Boolean).forEach((n) => console.log(`SAMPLE narrowing: ${n}`));
  if (samples.multi) console.log(`SAMPLE multi-file: ${samples.multi}`);
  if (samples.mediaError) console.log(`SAMPLE media (${samples.mediaTimeMs}ms): ${samples.mediaError}`);
  console.log(`SUMMARY ${results.length - failed}/${results.length} checks passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
