import { realpathSync } from 'fs';
import { tmpdir } from 'os';
import { defineConfig } from 'vitest/config';

// At this upstream version validatePath compares paths before resolving symlinks, and macOS's
// temp directory sits behind the /var -> /private/var symlink, so tests use the resolved path.
process.env.TMPDIR = realpathSync(tmpdir());

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['**/__tests__/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['**/*.ts'],
      exclude: ['**/__tests__/**', '**/dist/**'],
    },
  },
});
