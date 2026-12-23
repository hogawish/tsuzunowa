import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';
const root = path.dirname(fileURLToPath(import.meta.url));

// Portable PostgreSQL integration tests; never load existing host test credentials.
export default defineConfig({
  root,
  resolve: {
    alias: {
      '@colanode/server': path.resolve(root, 'src'),
      '@colanode/core': path.resolve(root, '../../packages/core/src'),
      '@colanode/crdt': path.resolve(root, '../../packages/crdt/src'),
    },
  },
  test: {
    globalSetup: [],
    setupFiles: [],
    include: [
      'test/api/notion-enrichment-field-types.test.ts',
      'test/unit/source-search.test.ts',
      'test/unit/notion-migration.test.ts',
      'test/unit/notion-read-controls.test.ts',
      'test/unit/node-create-timing.test.ts',
      'test/unit/device-version.test.ts',
      'test/unit/server-appearance.test.ts',
      'test/unit/account-recovery-inventory.test.ts',
    ],
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
