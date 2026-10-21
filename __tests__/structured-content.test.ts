import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { spawn } from 'child_process';

/**
 * Upstream checked here that structuredContent.content is a string (issues #3110, #3106, #3093).
 * bounded-filesystem-mcp drops outputSchema and structuredContent, so these tests check that
 * structuredContent is absent and run the same content checks on the text block instead.
 */
function textOf(result: Awaited<ReturnType<Client['callTool']>>): string {
  expect(result.structuredContent).toBeUndefined();
  const content = result.content as Array<{ type: string; text: string }>;
  expect(content).toHaveLength(1);
  expect(content[0].type).toBe('text');
  return content[0].text;
}

describe('plain text results without structuredContent', () => {
  let client: Client;
  let transport: StdioClientTransport;
  let testDir: string;

  beforeEach(async () => {
    // Create a temp directory for testing
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-fs-test-'));

    // Create test files
    await fs.writeFile(path.join(testDir, 'test.txt'), 'test content');
    await fs.mkdir(path.join(testDir, 'subdir'));
    await fs.writeFile(path.join(testDir, 'subdir', 'nested.txt'), 'nested content');

    // Start the MCP server
    const serverPath = path.resolve(__dirname, '../dist/index.js');
    transport = new StdioClientTransport({
      command: 'node',
      args: [serverPath, testDir],
    });

    client = new Client({
      name: 'test-client',
      version: '1.0.0',
    }, {
      capabilities: {}
    });

    await client.connect(transport);
  });

  afterEach(async () => {
    await client?.close();
    await fs.rm(testDir, { recursive: true, force: true });
  });

  describe('directory_tree', () => {
    it('should return plain text without structuredContent', async () => {
      const result = await client.callTool({
        name: 'directory_tree',
        arguments: { path: testDir }
      });
      const text = textOf(result);

      // The content should be valid JSON representing the tree
      const treeData = JSON.parse(text);
      expect(Array.isArray(treeData)).toBe(true);
    });
  });

  describe('list_directory_with_sizes', () => {
    it('should return plain text without structuredContent', async () => {
      const result = await client.callTool({
        name: 'list_directory_with_sizes',
        arguments: { path: testDir }
      });
      const text = textOf(result);

      // The content should contain directory listing info
      expect(text).toContain('[FILE]');
    });
  });

  describe('move_file', () => {
    it('should return plain text without structuredContent', async () => {
      const sourcePath = path.join(testDir, 'test.txt');
      const destPath = path.join(testDir, 'moved.txt');

      const result = await client.callTool({
        name: 'move_file',
        arguments: {
          source: sourcePath,
          destination: destPath
        }
      });
      const text = textOf(result);

      // The content should contain success message
      expect(text).toContain('Successfully moved');
    });
  });

  describe('list_directory (control - already working)', () => {
    it('should return plain text without structuredContent', async () => {
      const result = await client.callTool({
        name: 'list_directory',
        arguments: { path: testDir }
      });

      const text = textOf(result);
    });
  });

  describe('search_files (control - already working)', () => {
    it('should return plain text without structuredContent', async () => {
      const result = await client.callTool({
        name: 'search_files',
        arguments: {
          path: testDir,
          pattern: '*.txt'
        }
      });

      const text = textOf(result);
    });
  });
});
