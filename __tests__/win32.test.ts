// Runs the Windows path handling on any host: `path` is replaced by `path.win32`,
// `process.platform` reads "win32", and the filesystem is a fake network share.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { realpath } = vi.hoisted(() => ({ realpath: vi.fn() }));

vi.mock('path', async () => {
  const actual = await vi.importActual<typeof import('path')>('path');
  return { ...actual.win32, default: actual.win32 };
});
vi.mock('fs/promises', () => ({ default: { realpath }, realpath }));

const { isPathWithinAllowedDirectories } = await import('../path-validation.js');
const { normalizePath } = await import('../path-utils.js');
const { setAllowedDirectories, validatePath } = await import('../lib.js');

const realPlatform = process.platform;
beforeAll(() => Object.defineProperty(process, 'platform', { value: 'win32' }));
afterAll(() => Object.defineProperty(process, 'platform', { value: realPlatform }));

describe('isPathWithinAllowedDirectories on Windows', () => {
  it.each(['\\\\srv\\share', '\\\\srv\\share\\', '//srv/share/'])('allows paths under the share root %s', (root) => {
    expect(isPathWithinAllowedDirectories('\\\\srv\\share\\', [root])).toBe(true);
    expect(isPathWithinAllowedDirectories('\\\\srv\\share\\new.txt', [root])).toBe(true);
    expect(isPathWithinAllowedDirectories('\\\\srv\\share\\a\\b\\', [root])).toBe(true);
  });

  it.each([
    '\\\\srv\\share-evil\\file',
    '\\\\srv\\other\\file',
    '\\\\srv2\\share\\file',
    '\\\\srv\\share-evil\\..\\share2\\file',
    'C:\\share\\file',
  ])('refuses %s for the share root', (outside) => {
    expect(isPathWithinAllowedDirectories(outside, ['\\\\srv\\share\\'])).toBe(false);
  });

  it('refuses siblings of a directory inside a share', () => {
    const allowed = ['\\\\srv\\share\\project'];
    expect(isPathWithinAllowedDirectories('\\\\srv\\share\\project\\file', allowed)).toBe(true);
    expect(isPathWithinAllowedDirectories('\\\\srv\\share\\project2\\file', allowed)).toBe(false);
    expect(isPathWithinAllowedDirectories('\\\\srv\\share\\project\\..\\other', allowed)).toBe(false);
  });

  it('ignores case', () => {
    expect(isPathWithinAllowedDirectories('\\\\FILESERVER\\TeamShare\\Reports', ['\\\\fileserver\\teamshare\\'])).toBe(true);
    expect(isPathWithinAllowedDirectories('c:\\users\\ME\\file', ['C:\\Users\\me'])).toBe(true);
    expect(isPathWithinAllowedDirectories('c:\\users', ['C:\\'])).toBe(true);
  });

  it('does not treat a lookalike letter as a case variant', () => {
    // U+212A KELVIN SIGN lowercases to "k", but Windows keeps the two names distinct.
    expect(isPathWithinAllowedDirectories('C:\\wor\u212A\\file', ['C:\\work'])).toBe(false);
  });
});

describe('validatePath on a network share', () => {
  const root = '\\\\FILESERVER\\TeamShare\\';
  let existing: Map<string, string>;

  beforeEach(() => {
    existing = new Map([
      [root, root],
      [`${root}Reports`, `${root}Reports`],
      [`${root}escape`, 'C:\\Windows'],
    ]);
    realpath.mockImplementation(async (p: string) => {
      const target = existing.get(p);
      if (target === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return target;
    });
    setAllowedDirectories([normalizePath(root)]);
  });

  it('accepts an existing subfolder', async () => {
    await expect(validatePath(`${root}Reports`)).resolves.toBe(`${root}Reports`);
  });

  it.each([
    `${root}New Folder`,
    `${root}New Folder\\`,
    '//FILESERVER/TeamShare/New Folder',
  ])('accepts %s, which does not exist yet', async (requested) => {
    await expect(validatePath(requested)).resolves.toBe(`${root}New Folder`);
  });

  it('accepts a new file in a subfolder', async () => {
    await expect(validatePath(`${root}Reports\\new.txt`)).resolves.toBe(`${root}Reports\\new.txt`);
  });

  it('refuses a link that leaves the share', async () => {
    await expect(validatePath(`${root}escape`)).rejects.toThrow('symlink target outside allowed directories');
  });
});
