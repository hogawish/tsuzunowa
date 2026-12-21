import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

// The package refers to itself through `@colanode/client/...`, and its
// `exports` only lists the barrel files. Tests reach individual modules, so
// those specifiers are resolved against the sources here.
const src = fileURLToPath(new URL('./src', import.meta.url));

export default defineConfig({
  resolve: {
    alias: [{ find: /^@colanode\/client\/(.*)$/, replacement: `${src}/$1` }],
  },
});
