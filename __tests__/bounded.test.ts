import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import {
  DEFAULT_MAX_MEDIA_BYTES,
  DEFAULT_MAX_RESULT_CHARS,
  capText,
  cutIndex,
  joinMultipleFiles,
  narrowingNotice,
  pagingNotice,
  parseServerArgs,
  readMultipleFiles,
  readTextWindow,
  windowResult,
  type MultiFileEntry,
} from '../bounded.js';
import { setAllowedDirectories } from '../lib.js';

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const PAGING_TAIL = /\n\[Result truncated: [^\n]*Call again with offset=(\d+) to continue\.\]$/;

describe('parseServerArgs', () => {
  it('uses the defaults when nothing is given', () => {
    expect(parseServerArgs(['/a', '/b'], {})).toEqual({
      directories: ['/a', '/b'],
      limits: { maxResultChars: 50_000, maxMediaBytes: 5 * 1024 * 1024 },
    });
    expect(DEFAULT_MAX_RESULT_CHARS).toBe(50_000);
    expect(DEFAULT_MAX_MEDIA_BYTES).toBe(5 * 1024 * 1024);
  });

  it('reads both flags in separate-value form', () => {
    const { directories, limits } = parseServerArgs(
      ['--max-result-chars', '123', '/a', '--max-media-bytes', '456', '/b'], {});
    expect(directories).toEqual(['/a', '/b']);
    expect(limits).toEqual({ maxResultChars: 123, maxMediaBytes: 456 });
  });

  it('reads both flags in = form', () => {
    const { directories, limits } = parseServerArgs(
      ['--max-result-chars=123', '--max-media-bytes=456', '/a'], {});
    expect(directories).toEqual(['/a']);
    expect(limits).toEqual({ maxResultChars: 123, maxMediaBytes: 456 });
  });

  it('reads limits from the environment', () => {
    const { limits } = parseServerArgs(['/a'], {
      BOUNDED_FS_MAX_RESULT_CHARS: '77',
      BOUNDED_FS_MAX_MEDIA_BYTES: '88',
    });
    expect(limits).toEqual({ maxResultChars: 77, maxMediaBytes: 88 });
  });

  it('ignores empty environment values', () => {
    const { limits } = parseServerArgs(['/a'], { BOUNDED_FS_MAX_RESULT_CHARS: '' });
    expect(limits.maxResultChars).toBe(50_000);
  });

  it('lets a flag beat the environment in both forms', () => {
    const env = { BOUNDED_FS_MAX_RESULT_CHARS: '77', BOUNDED_FS_MAX_MEDIA_BYTES: '88' };
    expect(parseServerArgs(['--max-result-chars', '5', '/a'], env).limits)
      .toEqual({ maxResultChars: 5, maxMediaBytes: 88 });
    expect(parseServerArgs(['--max-media-bytes=6', '/a'], env).limits)
      .toEqual({ maxResultChars: 77, maxMediaBytes: 6 });
  });

  it.each(['0', '-1', '1.5', 'abc', '', '1e3', '+5', '99999999999999999999'])(
    'rejects %j as a flag value', (value) => {
      expect(() => parseServerArgs(['--max-result-chars', value, '/a'], {})).toThrow(/--max-result-chars/);
      expect(() => parseServerArgs([`--max-media-bytes=${value}`, '/a'], {})).toThrow(/--max-media-bytes/);
    });

  it.each(['0', '-1', '1.5', 'abc', '99999999999999999999'])('rejects %j as an environment value', (value) => {
    expect(() => parseServerArgs(['/a'], { BOUNDED_FS_MAX_RESULT_CHARS: value })).toThrow(/BOUNDED_FS_MAX_RESULT_CHARS/);
    expect(() => parseServerArgs(['/a'], { BOUNDED_FS_MAX_MEDIA_BYTES: value })).toThrow(/BOUNDED_FS_MAX_MEDIA_BYTES/);
  });

  it('rejects a flag with no value', () => {
    expect(() => parseServerArgs(['/a', '--max-result-chars'], {})).toThrow(/needs a value/);
    expect(() => parseServerArgs(['/a', '--max-media-bytes'], {})).toThrow(/needs a value/);
  });

  it('rejects a flag that would swallow a directory as its value', () => {
    expect(() => parseServerArgs(['--max-result-chars', '/a'], {})).toThrow(/positive integer/);
  });

  it('rejects a bad flag even when the environment is valid', () => {
    expect(() => parseServerArgs(['--max-result-chars=0'], { BOUNDED_FS_MAX_RESULT_CHARS: '10' })).toThrow();
  });

  it('keeps directories named like Object.prototype members or containing = as directories', () => {
    const dirs = ['toString', 'constructor', '__proto__', 'hasOwnProperty', '/tmp/a=b', 'x=', '=y'];
    const { directories, limits } = parseServerArgs(dirs, {});
    expect(directories).toEqual(dirs);
    expect(limits).toEqual({ maxResultChars: 50_000, maxMediaBytes: 5 * 1024 * 1024 });
  });

  it('does not treat a flag-like prefix as a flag', () => {
    expect(parseServerArgs(['--max-result-chars-x=5', '--max-result'], {}).directories)
      .toEqual(['--max-result-chars-x=5', '--max-result']);
  });
});

describe('notices', () => {
  it('formats the paging notice with grouped numbers and an ungrouped offset', () => {
    expect(pagingNotice(0, 50_000, 1_234_567)).toBe(
      '[Result truncated: showing characters 1-50,000 of 1,234,567. Call again with offset=50000 to continue.]');
    expect(pagingNotice(50_000, 100_000, 1_234_567)).toBe(
      '[Result truncated: showing characters 50,001-100,000 of 1,234,567. Call again with offset=100000 to continue.]');
  });

  it('formats the narrowing notice with and without detail', () => {
    expect(narrowingNotice(1234, 5678, 'pass fewer paths')).toBe(
      '[Result truncated: showing characters 1-1,234 of 5,678. To see the rest, narrow the request: pass fewer paths.]');
    expect(narrowingNotice(1, 2, 'h', '1 of 3 requested files were included in full. ')).toBe(
      '[Result truncated: showing characters 1-1 of 2. 1 of 3 requested files were included in full. To see the rest, narrow the request: h.]');
  });
});

describe('cutIndex', () => {
  it('returns the length when text is under or at the limit', () => {
    expect(cutIndex('abc', 5)).toBe(3);
    expect(cutIndex('abc', 3)).toBe(3);
    expect(cutIndex('', 1)).toBe(0);
  });

  it('cuts at the limit when over it', () => {
    expect(cutIndex('abcdef', 4)).toBe(4);
  });

  it('backs up so a surrogate pair is not split', () => {
    expect(cutIndex('a😀b', 2)).toBe(1);
    expect(cutIndex('a😀b', 3)).toBe(3);
    expect(cutIndex('a😀', 3)).toBe(3);
    expect(cutIndex('😀😀', 3)).toBe(2);
  });
});

describe('capText', () => {
  it('returns text unchanged under and at the limit', () => {
    expect(capText('abc', 10, 'hint')).toBe('abc');
    expect(capText('abc', 3, 'hint')).toBe('abc');
  });

  it('cuts and appends a narrowing notice when over the limit', () => {
    expect(capText('abcdefghij', 4, 'use a pattern')).toBe(
      'abcd\n[Result truncated: showing characters 1-4 of 10. To see the rest, narrow the request: use a pattern.]');
  });

  it('does not split a surrogate pair at the boundary', () => {
    const out = capText('a😀bcd', 2, 'h');
    expect(out.startsWith('a\n[Result truncated: showing characters 1-1 of 6.')).toBe(true);
    expect(LONE_SURROGATE.test(out)).toBe(false);
  });
});

describe('text windows', () => {
  let dir: string;

  beforeAll(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'bounded-unit-')));
    setAllowedDirectories([dir]);
  });

  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function write(name: string, content: string): Promise<string> {
    const file = path.join(dir, name);
    await fs.writeFile(file, content, 'utf8');
    return file;
  }

  async function pageThrough(file: string, limit: number, viaNotice: boolean): Promise<string> {
    const pieces: string[] = [];
    let offset = 0;
    for (let guard = 0; guard < 500_000; guard++) {
      const window = await readTextWindow(file, offset, limit);
      expect(window.text).toBe((await fs.readFile(file, 'utf8')).slice(window.start, window.end));
      expect(LONE_SURROGATE.test(window.text)).toBe(false);
      if (!viaNotice) {
        pieces.push(window.text);
        if (window.end >= window.total) return pieces.join('');
        offset = window.end;
        continue;
      }
      const result = windowResult(window);
      const tail = PAGING_TAIL.exec(result);
      if (!tail) {
        expect(window.end).toBe(window.total);
        pieces.push(result);
        return pieces.join('');
      }
      pieces.push(result.slice(0, tail.index));
      expect(Number(tail[1])).toBe(window.end);
      expect(window.end).toBeGreaterThan(offset);
      offset = Number(tail[1]);
    }
    throw new Error('paging did not terminate');
  }

  describe('readTextWindow', () => {
    it('reads an ASCII window and reports bounds', async () => {
      const file = await write('ascii.txt', '0123456789');
      expect(await readTextWindow(file, 2, 5)).toEqual({ text: '23456', start: 2, end: 7, total: 10 });
    });

    it('reaches the end without a notice when the window is exactly the remainder', async () => {
      const file = await write('exact.txt', '0123456789');
      const window = await readTextWindow(file, 0, 10);
      expect(window).toEqual({ text: '0123456789', start: 0, end: 10, total: 10 });
      expect(windowResult(window)).toBe('0123456789');
    });

    it('appends the paging notice when the window ends before EOF', async () => {
      const file = await write('notice.txt', '0123456789');
      expect(windowResult(await readTextWindow(file, 0, 9))).toBe(
        '012345678\n[Result truncated: showing characters 1-9 of 10. Call again with offset=9 to continue.]');
    });

    it('clips a window that runs past EOF without a notice', async () => {
      const file = await write('clip.txt', '0123456789');
      const window = await readTextWindow(file, 8, 100);
      expect(window).toEqual({ text: '89', start: 8, end: 10, total: 10 });
      expect(windowResult(window)).toBe('89');
    });

    it('counts code units for multi-byte characters', async () => {
      const file = await write('multi.txt', 'é中😀');
      const window = await readTextWindow(file, 0, 100);
      expect(window.total).toBe(4);
      expect(window.text).toBe('é中😀');
    });

    it('returns an empty window when offset equals the total', async () => {
      const file = await write('at-end.txt', 'abc😀');
      const window = await readTextWindow(file, 5, 10);
      expect(window).toEqual({ text: '', start: 5, end: 5, total: 5 });
      expect(windowResult(window)).toBe('');
    });

    it('handles an empty file at offset 0', async () => {
      const file = await write('empty.txt', '');
      expect(await readTextWindow(file, 0, 10)).toEqual({ text: '', start: 0, end: 0, total: 0 });
    });

    it('rejects an offset past the end', async () => {
      const file = await write('past.txt', 'abc');
      await expect(readTextWindow(file, 4, 10)).rejects.toThrow(/offset 4 is past the end.*3 characters/);
    });

    it('moves a start on a low surrogate back to include the whole pair', async () => {
      const file = await write('low-start.txt', 'a😀b');
      const window = await readTextWindow(file, 2, 10);
      expect(window).toEqual({ text: '😀b', start: 1, end: 4, total: 4 });
    });

    it('moves an end that would split a pair back', async () => {
      const file = await write('end-split.txt', 'ab😀c');
      const window = await readTextWindow(file, 0, 3);
      expect(window).toEqual({ text: 'ab', start: 0, end: 2, total: 5 });
      expect(windowResult(window)).toContain('offset=2 ');
    });

    it('advances past a pair when limit=1 would otherwise return nothing', async () => {
      const file = await write('limit-one.txt', '😀b');
      const window = await readTextWindow(file, 0, 1);
      expect(window).toEqual({ text: '😀', start: 0, end: 2, total: 3 });
    });

    it('advances past a pair with limit=1 at an offset on its low surrogate', async () => {
      const file = await write('limit-one-low.txt', 'a😀b');
      const window = await readTextWindow(file, 2, 1);
      expect(window.text).toBe('😀');
      expect(window.end).toBeGreaterThan(2);
    });

    it('terminates paging one character at a time over emoji', async () => {
      const original = '😀'.repeat(20) + 'x😀y';
      const file = await write('emoji-limit-one.txt', original);
      expect(await pageThrough(file, 1, false)).toBe(original);
      expect(await pageThrough(file, 1, true)).toBe(original);
    });

    describe('around the 64 KiB stream chunk boundary', () => {
      const tail = 'tail😀é中end';
      const emojiAtChunkEdge = 'a'.repeat(65534) + '😀' + tail;
      // Bytes 65534-65537 of the file are the emoji, split across two chunks.
      const twoBoundaries = 'a'.repeat(65534) + '😀' + 'b'.repeat(65532) + '😀' + tail;
      const twoByteSplit = 'a'.repeat(65535) + 'é' + tail;
      const threeByteSplitA = 'a'.repeat(65535) + '中' + tail;
      const threeByteSplitB = 'a'.repeat(65534) + '中' + tail;

      it.each([
        ['emoji split across chunks', emojiAtChunkEdge],
        ['two emoji each split across chunks', twoBoundaries],
        ['2-byte char split across chunks', twoByteSplit],
        ['3-byte char split after its first byte', threeByteSplitA],
        ['3-byte char split after its second byte', threeByteSplitB],
      ])('reports the right total and content for %s', async (name, original) => {
        const file = await write(`chunk-${name.replace(/\W+/g, '-')}.txt`, original);
        const window = await readTextWindow(file, 0, original.length);
        expect(window.total).toBe(original.length);
        expect(window.text).toBe(original);
      });

      it('windows around the split emoji keep the pair whole', async () => {
        const file = await write('chunk-emoji-windows.txt', emojiAtChunkEdge);
        const cases: Array<[number, number, number, number]> = [
          [65533, 4, 65533, 65537],
          [65533, 2, 65533, 65534],
          [65534, 1, 65534, 65536],
          [65535, 2, 65534, 65536],
          [65535, 1, 65534, 65536],
          [65536, 3, 65536, 65539],
        ];
        for (const [offset, limit, start, end] of cases) {
          const window = await readTextWindow(file, offset, limit);
          expect([window.start, window.end]).toEqual([start, end]);
          expect(window.text).toBe(emojiAtChunkEdge.slice(start, end));
          expect(LONE_SURROGATE.test(window.text)).toBe(false);
        }
      });

      it('windows straddling a multi-byte character at the boundary match the source', async () => {
        for (const original of [twoByteSplit, threeByteSplitA, threeByteSplitB]) {
          const file = await write('chunk-straddle.txt', original);
          for (const offset of [65530, 65534, 65535, 65536, 65537]) {
            const window = await readTextWindow(file, offset, 4);
            expect(window.text).toBe(original.slice(window.start, window.end));
            expect(window.start).toBe(offset);
          }
        }
      });

      it.each([
        ['emoji split across chunks', emojiAtChunkEdge],
        ['two emoji each split across chunks', twoBoundaries],
        ['3-byte char split across chunks', threeByteSplitA],
      ])('reassembles %s through windows of several sizes', async (name, original) => {
        const file = await write(`chunk-reassemble-${name.replace(/\W+/g, '-')}.txt`, original);
        for (const limit of [997, 20_000, 65_534, 65_535, 65_536]) {
          expect(await pageThrough(file, limit, false)).toBe(original);
        }
        expect(await pageThrough(file, 30_000, true)).toBe(original);
      });
    });

    describe('reassembly', () => {
      const fixtures: Array<[string, string]> = [
        ['ascii', 'abcdefghij'.repeat(25)],
        ['mixed multi-byte', 'aé中😀b'.repeat(40)],
        ['emoji only', '😀'.repeat(50)],
        ['newlines and emoji', 'line one 😀\nline two é\r\nline three 中\n'.repeat(15)],
        ['single character', 'x'],
      ];

      it.each(fixtures)('joins every window back to the original for %s', async (name, original) => {
        const file = await write(`reassemble-${name.replace(/\W+/g, '-')}.txt`, original);
        for (const limit of [1, 2, 3, 7, 50, 1000]) {
          expect(await pageThrough(file, limit, false)).toBe(original);
          expect(await pageThrough(file, limit, true)).toBe(original);
        }
      });
    });
  });

  describe('joinMultipleFiles', () => {
    const complete = (p: string, text: string): MultiFileEntry =>
      ({ path: p, window: { text, start: 0, end: text.length, total: text.length } });

    it('joins entries the way upstream does when everything fits', () => {
      const entries = [complete('a', 'AAA'), complete('b', 'BBB'), { path: 'c', error: 'nope' }];
      expect(joinMultipleFiles(entries, 1000)).toBe('a:\nAAA\n\n---\nb:\nBBB\n\n---\nc: Error - nope');
    });

    it('adds no notice when the output is exactly the limit', () => {
      const entries = [complete('a', 'AAA'), complete('b', 'BBB')];
      const full = joinMultipleFiles(entries, 1000);
      expect(joinMultipleFiles(entries, full.length)).toBe(full);
      expect(joinMultipleFiles(entries, full.length - 1)).toContain('[Result truncated');
    });

    it('counts only entries that fit in full, using the real total of partial entries', () => {
      const partial: MultiFileEntry = { path: 'b', window: { text: 'y'.repeat(5), start: 0, end: 5, total: 500 } };
      const out = joinMultipleFiles([complete('a', 'x'.repeat(10)), partial], 30);
      expect(out).toBe(
        `a:\n${'x'.repeat(10)}\n\n---\nb:\n${'y'.repeat(5)}\n` +
        '[Result truncated: showing characters 1-27 of 523. 1 of 2 requested files were included in full. ' +
        'To see the rest, narrow the request: pass fewer paths, or read the remaining files one at a time with read_text_file using offset.]');
    });

    it('counts an erroring entry as included in full', () => {
      const out = joinMultipleFiles([{ path: 'e', error: 'bad' }, complete('a', 'x'.repeat(100))], 40);
      expect(out).toContain('1 of 2 requested files were included in full.');
    });

    it('counts zero when the first entry does not fit', () => {
      const out = joinMultipleFiles([complete('a', 'x'.repeat(100)), complete('b', 'y')], 10);
      expect(out).toContain('0 of 2 requested files were included in full.');
      expect(LONE_SURROGATE.test(out)).toBe(false);
    });
  });

  describe('readMultipleFiles', () => {
    const entryLength = (file: string, bodyLength: number) => file.length + 2 + bodyLength + 1;

    it('returns everything when it fits', async () => {
      const a = await write('multi-a.txt', 'AAA');
      const b = await write('multi-b.txt', 'BBB😀');
      expect(await readMultipleFiles([a, b], 10_000)).toBe(`${a}:\nAAA\n\n---\n${b}:\nBBB😀\n`);
    });

    it('reports a missing file inline and keeps going', async () => {
      const a = await write('multi-ok.txt', 'ok');
      const missing = path.join(dir, 'does-not-exist.txt');
      const out = await readMultipleFiles([missing, a], 10_000);
      expect(out.startsWith(`${missing}: Error - `)).toBe(true);
      expect(out).toContain(`${a}:\nok\n`);
    });

    it('reports a path outside the allowed directories inline', async () => {
      const outside = path.join(os.homedir(), 'not-allowed.txt');
      const out = await readMultipleFiles([outside], 10_000);
      expect(out).toContain(`${outside}: Error - `);
    });

    it('counts files included in full when the cap cuts the third file', async () => {
      const files = await Promise.all(['m1', 'm2', 'm3'].map((n) => write(`${n}.txt`, 'x'.repeat(100))));
      const cap = entryLength(files[0], 100) + 5 + entryLength(files[1], 100) + 10;
      const out = await readMultipleFiles(files, cap);
      const total = files.reduce((sum, f) => sum + entryLength(f, 100), 0) + 10;
      expect(out).toContain('\n[Result truncated: showing characters 1-' + cap.toLocaleString('en-US'));
      expect(out).toContain(`of ${total.toLocaleString('en-US')}. 2 of 3 requested files were included in full. To see the rest`);
      expect(out.indexOf('\n[Result truncated')).toBe(cap);
    });

    it('adds no notice when the files exactly fill the cap, and a notice one below', async () => {
      const files = await Promise.all(['e1', 'e2'].map((n) => write(`${n}.txt`, 'y'.repeat(50))));
      const exact = entryLength(files[0], 50) + 5 + entryLength(files[1], 50);
      expect(await readMultipleFiles(files, exact)).not.toContain('[Result truncated');
      expect(await readMultipleFiles(files, exact - 1)).toContain('1 of 2 requested files were included in full.');
    });

    it('reads a huge file only as far as the cap but reports its real size', async () => {
      const big = await write('big.txt', 'z'.repeat(5000));
      const out = await readMultipleFiles([big], 100);
      expect(out).toContain(`of ${entryLength(big, 5000).toLocaleString('en-US')}. 0 of 1 requested files were included in full.`);
      expect(out.indexOf('\n[Result truncated')).toBe(100);
    });

    it('does not split a surrogate pair at the cap', async () => {
      const file = await write('pair.txt', '😀'.repeat(200));
      const header = file.length + 2;
      for (const cap of [header + 1, header + 2, header + 3]) {
        const out = await readMultipleFiles([file], cap);
        expect(LONE_SURROGATE.test(out)).toBe(false);
      }
    });
  });
});

describe('cutIndex with a cap of one', () => {
  it('keeps a leading surrogate pair whole instead of cutting to nothing', () => {
    expect(cutIndex('😀abc', 1)).toBe(2);
  });
});

describe('capText with detail', () => {
  it('puts the detail before the hint', () => {
    expect(capText('abcdef', 3, 'do less', 'Already done. ')).toBe(
      'abc\n[Result truncated: showing characters 1-3 of 6. Already done. To see the rest, narrow the request: do less.]');
  });
});
