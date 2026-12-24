// Usage: node scripts/licenses/installed.mjs <output file> <product name>
// Lists every package in node_modules. Run it after `npm prune`, when only
// the packages that ship are left.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  buildLicenses,
  installedPackages,
  repositoryRoot,
} from './collect.mjs';

const [output, product] = process.argv.slice(2);
if (!output || !product) throw new Error('Expected an output file and a name');

const { count, text } = buildLicenses(
  installedPackages(join(repositoryRoot, 'node_modules')),
  product
);
writeFileSync(output, text);
console.log(`Wrote the licenses of ${count} packages to ${output}`);
