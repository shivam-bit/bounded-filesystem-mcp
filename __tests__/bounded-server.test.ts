import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const PAGING_TAIL = /\n\[Result truncated: [^\n]*Call again with offset=(\d+) to continue\.\]$/;

describe('bounded filesystem server', () => {
  let testDir: string;
  const clients: Client[] = [];

  beforeAll(async () => {
    testDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-bounded-test-')));
  });

  afterAll(async () => {
    await fs.rm(testDir, { recursive: true, force: true });
  });

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((c) => c.close()));
  });

  async function start(serverArgs: string[], env?: Record<string, string>): Promise<Client> {
    const transport = new StdioClientTransport({
      command: 'node',
      args: [path.resolve(__dirname, '../dist/index.js'), ...serverArgs, testDir],
      env,
    });
    const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} });
    clients.push(client);
    await client.connect(transport);
    return client;
  }

  async function call(client: Client, name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: args });
    const content = result.content as Array<{ type: string; text?: string; data?: string }>;
    return { result, text: content[0]?.text ?? '', isError: result.isError === true };
  }

  async function pageThrough(client: Client, tool: string, file: string, extra: Record<string, unknown> = {}) {
    const pieces: string[] = [];
    let offset = 0;
    for (let guard = 0; guard < 1000; guard++) {
      const { text, isError, result } = await call(client, tool, { path: file, offset, ...extra });
      expect(isError).toBe(false);
      expect(result.structuredContent).toBeUndefined();
      const tail = PAGING_TAIL.exec(text);
      if (!tail) {
        pieces.push(text);
        return pieces.join('');
      }
      const piece = text.slice(0, tail.index);
      expect(LONE_SURROGATE.test(piece)).toBe(false);
      pieces.push(piece);
      expect(Number(tail[1])).toBeGreaterThan(offset);
      offset = Number(tail[1]);
    }
    throw new Error('paging did not terminate');
  }

  it('reports the bounded-filesystem server name', async () => {
    const client = await start([]);
    expect(client.getServerVersion()?.name).toBe('bounded-filesystem');
  });

  describe('tools/list', () => {
    const upstreamParams: Record<string, string[]> = {
      read_file: ['path', 'tail', 'head'],
      read_text_file: ['path', 'tail', 'head'],
      read_media_file: ['path'],
      read_multiple_files: ['paths'],
      write_file: ['path', 'content'],
      edit_file: ['path', 'edits', 'dryRun'],
      create_directory: ['path'],
      list_directory: ['path'],
      list_directory_with_sizes: ['path', 'sortBy'],
      directory_tree: ['path', 'excludePatterns'],
      move_file: ['source', 'destination'],
      search_files: ['path', 'pattern', 'excludePatterns'],
      get_file_info: ['path'],
      list_allowed_directories: [],
    };

    it('keeps every upstream parameter and adds offset and limit to both read tools', async () => {
      const client = await start([]);
      const { tools } = await client.listTools();
      const byName = new Map(tools.map((t) => [t.name, t]));

      for (const [name, params] of Object.entries(upstreamParams)) {
        const tool = byName.get(name);
        expect(tool, name).toBeDefined();
        const properties = Object.keys((tool!.inputSchema.properties ?? {}) as object);
        for (const param of params) {
          expect(properties, `${name}.${param}`).toContain(param);
        }
      }

      for (const tool of tools) {
        expect(tool.outputSchema, tool.name).toBeUndefined();
      }

      for (const name of ['read_text_file', 'read_file']) {
        const properties = byName.get(name)!.inputSchema.properties as Record<string, { type: string; minimum?: number }>;
        expect(properties.offset).toMatchObject({ type: 'integer', minimum: 0 });
        expect(properties.limit).toMatchObject({ type: 'integer', minimum: 1 });
        expect(byName.get(name)!.inputSchema.required).toEqual(['path']);
      }
    });

    it('states the active cap in the read tool descriptions', async () => {
      const client = await start(['--max-result-chars', '1234']);
      const { tools } = await client.listTools();
      expect(tools.find((t) => t.name === 'read_text_file')!.description).toContain('1,234 characters');
    });
  });

  describe('read_text_file and read_file', () => {
    it('pages a file with emoji back together under a small cap', async () => {
      const original = Array.from({ length: 300 }, (_, i) => `row ${i} é中😀\n`).join('');
      const file = path.join(testDir, 'paged.txt');
      await fs.writeFile(file, original, 'utf8');
      const client = await start(['--max-result-chars', '1000']);

      expect(await pageThrough(client, 'read_text_file', file)).toBe(original);
      expect(await pageThrough(client, 'read_file', file)).toBe(original);
      expect(await pageThrough(client, 'read_text_file', file, { limit: 77 })).toBe(original);
    });

    it('gives the paging notice only when the window ends before EOF', async () => {
      const file = path.join(testDir, 'window.txt');
      await fs.writeFile(file, 'x'.repeat(3000), 'utf8');
      const client = await start(['--max-result-chars', '1000']);

      const first = await call(client, 'read_text_file', { path: file });
      expect(first.text).toBe(
        `${'x'.repeat(1000)}\n[Result truncated: showing characters 1-1,000 of 3,000. Call again with offset=1000 to continue.]`);

      const clamped = await call(client, 'read_text_file', { path: file, limit: 5000 });
      expect(clamped.text).toBe(first.text);

      const last = await call(client, 'read_text_file', { path: file, offset: 2500 });
      expect(last.text).toBe('x'.repeat(500));

      const atEnd = await call(client, 'read_text_file', { path: file, offset: 3000 });
      expect(atEnd.isError).toBe(false);
      expect(atEnd.text).toBe('');
    });

    it('rejects an offset past the end, and invalid offset or limit', async () => {
      const file = path.join(testDir, 'short.txt');
      await fs.writeFile(file, 'abc', 'utf8');
      const client = await start([]);

      const past = await call(client, 'read_text_file', { path: file, offset: 4 });
      expect(past.isError).toBe(true);
      expect(past.text).toContain('past the end');

      for (const bad of [{ offset: -1 }, { limit: 0 }, { offset: 1.5 }]) {
        expect((await call(client, 'read_text_file', { path: file, ...bad })).isError).toBe(true);
      }
    });

    it.each([
      ['head', { head: 2, offset: 0 }],
      ['tail', { tail: 2, limit: 5 }],
      ['head', { head: 2, offset: 1, limit: 5 }],
    ])('rejects %s combined with offset or limit', async (_name, args) => {
      const file = path.join(testDir, 'lines.txt');
      await fs.writeFile(file, 'a\nb\nc\n', 'utf8');
      const client = await start([]);
      for (const tool of ['read_text_file', 'read_file']) {
        const { isError, text } = await call(client, tool, { path: file, ...args });
        expect(isError).toBe(true);
        expect(text).toMatch(/head or tail/);
        expect(text).toMatch(/offset or limit/);
      }
    });

    it('still serves head and tail without paging parameters', async () => {
      const file = path.join(testDir, 'lines2.txt');
      await fs.writeFile(file, 'a\nb\nc', 'utf8');
      const client = await start([]);
      expect((await call(client, 'read_text_file', { path: file, head: 2 })).text).toBe('a\nb');
      expect((await call(client, 'read_text_file', { path: file, tail: 1 })).text).toBe('c');
    });

    it('applies the cap with a narrowing notice to a long head result', async () => {
      const file = path.join(testDir, 'long-lines.txt');
      await fs.writeFile(file, 'y'.repeat(5000) + '\nsecond\n', 'utf8');
      const client = await start(['--max-result-chars', '1000']);
      const { text } = await call(client, 'read_text_file', { path: file, head: 2 });
      expect(text).toContain('narrow the request: use a smaller head or tail, or page through the file with offset and limit instead.]');
      expect(text.startsWith('y'.repeat(1000) + '\n[Result truncated')).toBe(true);
    });

    it('uses a 50,000 character cap by default', async () => {
      const file = path.join(testDir, 'default-cap.txt');
      const original = 'a'.repeat(120_000);
      await fs.writeFile(file, original, 'utf8');
      const client = await start([]);

      const first = await call(client, 'read_text_file', { path: file });
      expect(first.text).toBe(
        `${'a'.repeat(50_000)}\n[Result truncated: showing characters 1-50,000 of 120,000. Call again with offset=50000 to continue.]`);
      const last = await call(client, 'read_text_file', { path: file, offset: 100_000 });
      expect(last.text).toBe('a'.repeat(20_000));
      expect(await pageThrough(client, 'read_text_file', file)).toBe(original);
    });

    it('takes the cap from the = flag form, the environment, and lets the flag win', async () => {
      const file = path.join(testDir, 'cap-sources.txt');
      await fs.writeFile(file, 'b'.repeat(500), 'utf8');

      const viaFlag = await start(['--max-result-chars=100']);
      expect((await call(viaFlag, 'read_text_file', { path: file })).text).toContain('offset=100 ');

      const viaEnv = await start([], { BOUNDED_FS_MAX_RESULT_CHARS: '200' });
      expect((await call(viaEnv, 'read_text_file', { path: file })).text).toContain('offset=200 ');

      const both = await start(['--max-result-chars', '300'], { BOUNDED_FS_MAX_RESULT_CHARS: '200' });
      expect((await call(both, 'read_text_file', { path: file })).text).toContain('offset=300 ');
    });
  });

  describe('startup validation', () => {
    it('exits on an invalid limit', async () => {
      await expect(start(['--max-result-chars', '0'])).rejects.toThrow();
      await expect(start(['--max-media-bytes=abc'])).rejects.toThrow();
    });
  });

  describe('read_multiple_files', () => {
    it('reports how many files were included in full', async () => {
      const files = await Promise.all(['r1', 'r2', 'r3'].map(async (n) => {
        const file = path.join(testDir, `${n}.txt`);
        await fs.writeFile(file, 'q'.repeat(400), 'utf8');
        return file;
      }));
      const entry = files[0].length + 2 + 400 + 1;
      const cap = entry * 2 + 5 + 10;
      const client = await start(['--max-result-chars', String(cap)]);

      const { text, result } = await call(client, 'read_multiple_files', { paths: files });
      const total = (entry * 3 + 10).toLocaleString('en-US');
      expect(text.indexOf('\n[Result truncated')).toBe(cap);
      expect(text).toContain(`of ${total}. 2 of 3 requested files were included in full. To see the rest, narrow the request:`);
      expect(result.structuredContent).toBeUndefined();
    });

    it('returns everything without a notice when it fits', async () => {
      const a = path.join(testDir, 'fit-a.txt');
      const b = path.join(testDir, 'fit-b.txt');
      await fs.writeFile(a, 'AAA', 'utf8');
      await fs.writeFile(b, 'BBB', 'utf8');
      const client = await start(['--max-result-chars', '1000']);
      const { text } = await call(client, 'read_multiple_files', { paths: [a, b] });
      expect(text).toBe(`${a}:\nAAA\n\n---\n${b}:\nBBB\n`);
    });
  });

  describe('tools without paging', () => {
    const crowded = 'crowded';

    beforeAll(async () => {
      const dir = path.join(testDir, crowded);
      await fs.mkdir(dir);
      await Promise.all(Array.from({ length: 300 }, (_, i) =>
        fs.writeFile(path.join(dir, `entry-${String(i).padStart(3, '0')}.txt`), 'x')));
    });

    it('directory_tree gets a narrowing notice', async () => {
      const client = await start(['--max-result-chars', '1000']);
      const { text, result } = await call(client, 'directory_tree', { path: path.join(testDir, crowded) });
      const match = /^([\s\S]*)\n\[Result truncated: showing characters 1-([\d,]+) of ([\d,]+)\. To see the rest, narrow the request: pass a deeper path, or add excludePatterns\.\]$/.exec(text);
      expect(match).not.toBeNull();
      const shown = Number(match![2].replace(/,/g, ''));
      expect(match![1].length).toBe(shown);
      expect(shown).toBeLessThanOrEqual(1000);
      expect(Number(match![3].replace(/,/g, ''))).toBeGreaterThan(1000);
      expect(match![1].startsWith('[\n')).toBe(true);
      expect(result.structuredContent).toBeUndefined();
    });

    it('directory_tree is untouched under the cap', async () => {
      const client = await start(['--max-result-chars', '1000']);
      const small = path.join(testDir, 'small-tree');
      await fs.mkdir(small);
      await fs.writeFile(path.join(small, 'one.txt'), '1');
      const { text } = await call(client, 'directory_tree', { path: small });
      expect(JSON.parse(text)).toEqual([{ name: 'one.txt', type: 'file' }]);
    });

    it('search_files gets a narrowing notice', async () => {
      const client = await start(['--max-result-chars', '1000']);
      const { text } = await call(client, 'search_files', { path: path.join(testDir, crowded), pattern: '*.txt' });
      expect(text).toMatch(/\n\[Result truncated: showing characters 1-[\d,]+ of [\d,]+\. To see the rest, narrow the request: use a narrower pattern or a deeper path, or add excludePatterns\.\]$/);
      expect(text.indexOf('\n[Result truncated')).toBeLessThanOrEqual(1000);
    });

    it('search_files returns a narrow match in full', async () => {
      const client = await start(['--max-result-chars', '1000']);
      const { text } = await call(client, 'search_files', { path: path.join(testDir, crowded), pattern: '*-007.txt' });
      expect(text).toBe(path.join(testDir, crowded, 'entry-007.txt'));
    });

    it('list_directory gets a narrowing notice', async () => {
      const client = await start(['--max-result-chars', '1000']);
      const { text } = await call(client, 'list_directory', { path: path.join(testDir, crowded) });
      expect(text).toContain('narrow the request: list a subdirectory, or use search_files with a pattern.]');
    });
  });

  describe('read_media_file', () => {
    it('refuses a file over the byte limit and serves one at the limit', async () => {
      const over = path.join(testDir, 'over.png');
      const at = path.join(testDir, 'at.png');
      await fs.writeFile(over, Buffer.alloc(101, 1));
      await fs.writeFile(at, Buffer.alloc(100, 2));
      const client = await start(['--max-media-bytes', '100']);

      const refused = await call(client, 'read_media_file', { path: over });
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain('101 bytes');
      expect(refused.text).toContain('limit is 100 bytes');
      expect(refused.result.structuredContent).toBeUndefined();

      const served = await call(client, 'read_media_file', { path: at });
      expect(served.isError).toBe(false);
      expect(served.result.structuredContent).toBeUndefined();
      const item = (served.result.content as Array<{ type: string; data: string; mimeType: string }>)[0];
      expect(item).toMatchObject({ type: 'image', mimeType: 'image/png' });
      expect(Buffer.from(item.data, 'base64')).toEqual(Buffer.alloc(100, 2));
    });

    it('takes the byte limit from the environment', async () => {
      const file = path.join(testDir, 'env.png');
      await fs.writeFile(file, Buffer.alloc(11, 3));
      const client = await start([], { BOUNDED_FS_MAX_MEDIA_BYTES: '10' });
      const { isError, text } = await call(client, 'read_media_file', { path: file });
      expect(isError).toBe(true);
      expect(text).toContain('limit is 10 bytes');
    });

    it('serves a file under the default 5 MiB limit', async () => {
      const file = path.join(testDir, 'default.png');
      await fs.writeFile(file, Buffer.alloc(1024, 4));
      const client = await start([]);
      expect((await call(client, 'read_media_file', { path: file })).isError).toBe(false);
    });
  });
});
