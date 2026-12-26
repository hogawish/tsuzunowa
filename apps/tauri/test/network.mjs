// Leaves the app open and records every request of the web view, its own ones
// included: `node test/network.mjs [seconds]`. Nothing may leave this device.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { startApp } from './screen.mjs';

const seconds = Number(process.argv[2] ?? 45);
const folder = mkdtempSync(join(tmpdir(), 'tsuzunowa-network-'));
const log = join(folder, 'network.json');
const app = await startApp(folder, {
  args: `--log-net-log=${log}`,
  port: 9334,
});
// The record says little unless the app was started as people start it.
const started = execFileSync(
  'powershell.exe',
  [
    '-NoProfile',
    '-Command',
    `(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe' AND ParentProcessId=${app.child.pid}").CommandLine`,
  ],
  { encoding: 'utf8' }
);
const isolated =
  started.includes('--host-resolver-rules') &&
  started.includes('--disable-background-networking');
console.log('started with the arguments of the app:', isolated);
await sleep(seconds * 1000);
await app.close();
await sleep(2000);

const requests = new Set();
for (const [, url] of readFileSync(log, 'utf8').matchAll(
  /"(?:url|original_url)":"(\w+:\/\/[^"?]+)/g
))
  requests.add(new URL(url).host);
rmSync(folder, { recursive: true, force: true, maxRetries: 5 });

const own = requests.delete('tauri.localhost');
const outside = [...requests].filter((host) => !host.endsWith('.localhost'));
console.log(`${seconds} seconds, asked outside for:`, outside);
// Without the requests of the page itself, the record was not made.
process.exit(isolated && own && !outside.length ? 0 : 1);
