import { resolve } from 'node:path';

import viteReact from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

import { bundledLicenses } from '../../scripts/licenses/vite-plugin.mjs';

const licenses = bundledLicenses('the Tsuzunowa web app');

// https://vitejs.dev/config/
export default defineConfig({
  test: {
    globals: true,
    environment: 'jsdom',
    // Limit concurrent jsdom workers on CI so CPU contention does not starve
    // the large-branch tests. CI splits the files over two runners instead.
    maxWorkers: process.env.CI ? 1 : undefined,
    // Finding elements by role reads the style of every element, which jsdom
    // does slowly. On a busy runner that alone can pass five seconds.
    testTimeout: 20_000,
    setupFiles: ['./test/setup-dom.ts'],
  },
  resolve: {
    alias: {
      '@colanode/web': resolve(__dirname, './src'),
      '@colanode/core': resolve(__dirname, '../../packages/core/src'),
      '@colanode/crdt': resolve(__dirname, '../../packages/crdt/src'),
      '@colanode/client': resolve(__dirname, '../../packages/client/src'),
      '@colanode/ui': resolve(__dirname, '../../packages/ui/src'),
    },
  },
  optimizeDeps: {
    exclude: ['@sqlite.org/sqlite-wasm'],
  },
  worker: {
    format: 'es',
    plugins: () => [licenses.collect()],
    rollupOptions: {
      output: {
        entryFileNames: ({ name }) =>
          name === 'mermaid.worker'
            ? 'assets/lazy-workers/[name]-[hash].js'
            : 'assets/[name]-[hash].js',
        chunkFileNames: 'assets/lazy-workers/[name]-[hash].js',
      },
    },
  },
  plugins: [
    viteReact(),
    licenses.collect(),
    VitePWA({
      mode: 'development',
      base: '/',
      // index.html uses public/manifest.json as the single install manifest.
      // Do not inject a second manifest named after the internal npm package.
      manifest: false,
      includeAssets: ['favicon.ico'],
      devOptions: {
        enabled: true,
        type: 'module',
      },
      srcDir: 'src/workers',
      filename: 'service.ts',
      strategies: 'injectManifest',
      registerType: 'prompt',
      injectManifest: {
        minify: false,
        enableWorkboxModulesLogs: true,
        // Cache the diagram renderer on use, not during app installation.
        globIgnores: ['assets/lazy-workers/**'],
        maximumFileSizeToCacheInBytes: 10 * 1024 * 1024, // 10MB
        buildPlugins: { vite: [licenses.collect()] },
      },
    }),
    licenses.write(),
  ],
});
