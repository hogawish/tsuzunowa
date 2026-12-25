import { resolve } from 'node:path';

import { defineConfig } from 'vite';

const from = (path: string) => resolve(import.meta.dirname, path);

// For now this only builds the page that tries the services inside the app.
export default defineConfig({
  root: from('test'),
  base: './',
  resolve: {
    alias: {
      '@colanode/tauri': from('src'),
      '@colanode/core': from('../../packages/core/src'),
      '@colanode/crdt': from('../../packages/crdt/src'),
      '@colanode/client': from('../../packages/client/src'),
    },
  },
  build: {
    outDir: from('dist-test'),
    emptyOutDir: true,
    target: 'es2022',
  },
});
