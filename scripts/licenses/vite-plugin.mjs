import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { buildLicenses, packageRoot, repositoryRoot } from './collect.mjs';

const OUTPUT = 'third-party-licenses.txt';

/**
 * Lists the packages that end up in a Vite build. The page, its workers and
 * the service worker are separate builds, so each gets its own `collect()`
 * and `write()` goes last in the plugins of the page.
 *
 * @param {string} product
 */
export const bundledLicenses = (product) => {
  const packages = new Set();

  const collect = () => ({
    name: 'tsuzunowa:collect-licenses',
    apply: 'build',
    generateBundle() {
      // Watched files add the style sheets that PostCSS inlines.
      for (const id of [...this.getModuleIds(), ...this.getWatchFiles()]) {
        const root = packageRoot(id);
        if (root) packages.add(root);
        // Vite adds small helpers of its own to the output.
        if (id.startsWith('\0vite/')) {
          packages.add(join(repositoryRoot, 'node_modules', 'vite'));
        }
      }
    },
  });

  const write = () => {
    let outDir;
    return {
      name: 'tsuzunowa:write-licenses',
      apply: 'build',
      configResolved(config) {
        outDir = resolve(config.root, config.build.outDir);
      },
      closeBundle: {
        order: 'post',
        sequential: true,
        handler() {
          const { count, text } = buildLicenses(packages, product);
          writeFileSync(join(outDir, OUTPUT), text);
          console.log(`Wrote the licenses of ${count} packages to ${OUTPUT}`);
        },
      },
    };
  };

  return { collect, write };
};
