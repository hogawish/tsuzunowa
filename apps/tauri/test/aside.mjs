// Runs a test that opens windows: `node test/aside.mjs test/look.mjs`, with
// what the test takes after its name. Its windows are on a desktop of their
// own, as somebody may be typing on the one that is seen. That one is watched,
// and the test fails when one of its windows comes to the front there.
import { spawn } from 'node:child_process';
import { join } from 'node:path';

import { watchForeground } from './foreground.mjs';

const quote = (text) => {
  if (/["\r\n]/.test(text) || text.endsWith('\\'))
    throw new Error(`This cannot be passed on: ${text}`);
  return `"${text}"`;
};
const [test, ...more] = process.argv.slice(2);
const loader = test.endsWith('.ts') ? ['--import', 'tsx'] : [];
const command = [process.execPath, ...loader, test, ...more];

const watch = await watchForeground();
const child = spawn(
  'powershell.exe',
  [
    ...['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'],
    join(import.meta.dirname, 'aside.ps1'),
  ],
  {
    env: {
      ...process.env,
      TSUZUNOWA_ASIDE: 'yes',
      TSUZUNOWA_ASIDE_COMMAND: command.map(quote).join(' '),
    },
    stdio: ['ignore', 'inherit', 'inherit'],
    windowsHide: true,
  }
);
const code = await new Promise((done) => child.once('exit', done));
const { taken, changes, programs } = await watch.end();
console.log(
  `The front window changed ${changes} times meanwhile, ${taken.length} of them to one of`,
  programs.join(', ')
);
process.exit(code || (taken.length > 0 ? 1 : 0));
