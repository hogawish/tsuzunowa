import path from 'node:path';
import { fileURLToPath } from 'node:url';

import tsconfigPaths from 'vite-tsconfig-paths';
import { defineConfig } from 'vitest/config';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: rootDir,
  plugins: [tsconfigPaths()],
  resolve: {
    alias: {
      '@colanode/server': path.resolve(rootDir, 'src'),
      '@colanode/core': path.resolve(rootDir, '../../packages/core/src'),
      '@colanode/crdt': path.resolve(rootDir, '../../packages/crdt/src'),
    },
  },
  test: {
    environment: 'node',
    // Turbo runs other packages' tests alongside this suite on the CI runner.
    // Several server fixtures boot a PostgreSQL WASM engine; serial file
    // execution avoids competing boots starving the existing five-second tests.
    // Keep every assertion and timeout unchanged, including source lookup.
    maxWorkers: process.env.CI ? 1 : undefined,
    globalSetup: ['./test/global-setup.ts'],
    setupFiles: ['./test/setup-env.ts'],
    include: ['test/**/*.test.ts', 'test/**/*.spec.ts'],
  },
});
