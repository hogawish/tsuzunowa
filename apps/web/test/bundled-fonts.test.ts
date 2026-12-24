import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { expect, it } from 'vitest';

const assets = join(import.meta.dirname, '../../../assets');

// Fonts in assets are part of this repository and its builds. Fonts installed
// from npm carry their own license.
it('keeps a license beside every font file in assets', () => {
  const entries = readdirSync(assets, { recursive: true, withFileTypes: true });
  const folders = new Set(
    entries
      .filter(({ name }) => /\.(ttf|otf|woff2?)$/i.test(name))
      .map(({ parentPath }) => parentPath)
  );
  const unlicensed = [...folders].filter(
    (folder) =>
      !readdirSync(folder).some((name) => /^(OFL|LICENSE)/i.test(name))
  );
  expect(folders.size).toBeGreaterThan(0);
  expect(unlicensed).toEqual([]);
});
