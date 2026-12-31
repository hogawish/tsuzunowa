// Builds the test page, puts it into a debug build of the app, and runs that
// on a data folder of its own: `node test/aside.mjs test/run.mjs`.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const home = dirname(dirname(fileURLToPath(import.meta.url)));
const folder = mkdtempSync(join(tmpdir(), 'tsuzunowa-app-'));
const config = {
  identifier: 'io.github.hogawish.tsuzunowa.test',
  build: { frontendDist: '../dist-test' },
};
if (!process.env.CI && !process.env.TSUZUNOWA_ASIDE)
  throw new Error('Start it with: node test/aside.mjs test/run.mjs');
const result = spawnSync(
  'cargo',
  ['run', '--locked', '--manifest-path', join(home, 'src-tauri/Cargo.toml')],
  {
    env: {
      ...process.env,
      TAURI_CONFIG: JSON.stringify(config),
      TSUZUNOWA_TEST_DATA: join(folder, 'data'),
    },
    stdio: ['ignore', 'pipe', 'inherit'],
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10 * 60_000,
  }
);
rmSync(folder, { recursive: true, force: true });

const line = result.stdout?.split('\n').find((line) => line.startsWith('{'));
const report = line ? JSON.parse(line) : { ok: false, error: 'No report.' };
console.log(report.ok ? 'passed' : `failed: ${report.error}`);
console.table(report.times);
process.exit(report.ok ? 0 : 1);
