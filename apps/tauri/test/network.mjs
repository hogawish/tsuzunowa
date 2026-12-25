// Leaves the app open and records every request of the web view, its own ones
// included: `node test/network.mjs [seconds]`. Nothing may leave this device.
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
process.exit(own && !outside.length ? 0 : 1);
