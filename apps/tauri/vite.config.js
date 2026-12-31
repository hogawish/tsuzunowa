import { resolve } from 'node:path';

import viteReact from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

import { bundledLicenses } from '../../scripts/licenses/vite-plugin.mjs';

const from = (path) => resolve(import.meta.dirname, path);

// In test mode this builds the page that tries the services inside the app.
export default defineConfig(({ mode }) => {
  const test = mode === 'test';
  const licenses = bundledLicenses('the Tsuzunowa desktop app');
  return {
    publicDir: test ? false : from('public'),
    root: test ? from('test') : import.meta.dirname,
    base: test ? './' : '/',
    plugins: [viteReact(), licenses.collect(), licenses.write()],
    worker: { format: 'es', plugins: () => [licenses.collect()] },
    assetsInclude: ['**/*.db'],
    resolve: {
      alias: {
        '@colanode/tauri': from('src'),
        '@colanode/core': from('../../packages/core/src'),
        '@colanode/crdt': from('../../packages/crdt/src'),
        '@colanode/client': from('../../packages/client/src'),
        '@colanode/ui': from('../../packages/ui/src'),
      },
    },
    build: {
      outDir: from(test ? 'dist-test' : 'dist'),
      emptyOutDir: true,
      target: 'es2022',
      rollupOptions: test
        ? {}
        : { input: [from('index.html'), from('list.html')] },
    },
  };
});
