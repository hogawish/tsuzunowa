// Leaves the app open and records every request of the web view, its own ones
// included: `node test/aside.mjs test/network.mjs [seconds]`. Nothing may leave this device.
// A server is open in the same window, and that record must not have it either.
// Its sign-in does not appear in that record, so the connections of its
// processes are looked at as well. It only happens on a PC with a work account,
// and there for some of the new data folders: run this a few times.
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { serversOf, startApp } from './screen.mjs';

const seconds = Number(process.argv[2] ?? 45);
const folder = mkdtempSync(join(tmpdir(), 'tsuzunowa-network-'));
const log = join(folder, 'network.json');
let visits = 0;
const web = createServer((_, response) => {
  visits++;
  response.setHeader('Content-Type', 'text/html');
  response.end('<title>Shared</title>');
});
await new Promise((done) => web.listen(0, 'localhost', done));
const origin = `http://localhost:${web.address().port}`;
mkdirSync(serversOf(folder), { recursive: true });
writeFileSync(
  join(serversOf(folder), 'servers.json'),
  JSON.stringify({ servers: [{ id: 'a', origin }] })
);
const app = await startApp(folder, {
  args: `--log-net-log=${log}`,
  port: 9334,
});
// Once the page is there.
await app.until('!!window.__TAURI__?.core');
app.keepFromServers();
await app.evaluate(`window.__TAURI__.core.invoke('server_open', { id: 'a' })`);
// The record says little unless the app was started as people start it.
const started = execFileSync(
  'powershell.exe',
  [
    '-NoProfile',
    '-Command',
    `(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe' AND ParentProcessId=${app.child.pid}").CommandLine`,
  ],
  { encoding: 'utf8', windowsHide: true }
);
const isolated =
  started.includes('--host-resolver-rules') &&
  started.includes('--disable-background-networking');
console.log('started with the arguments of the app:', isolated);
const look = `
  $all = Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId
  $tree = @(${app.child.pid})
  foreach ($level in 1..3) {
    $tree += @($all | Where-Object { $tree -contains $_.ParentProcessId } | ForEach-Object { [int]$_.ProcessId })
  }
  Get-NetTCPConnection | Where-Object {
    $tree -contains $_.OwningProcess -and $_.RemoteAddress -notin '0.0.0.0', '::', '127.0.0.1', '::1'
  } | ForEach-Object { "$($_.RemoteAddress):$($_.RemotePort)" }`;
const connected = new Set();
const end = Date.now() + seconds * 1000;
while (Date.now() < end) {
  const found = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-Command', look],
    {
      encoding: 'utf8',
      windowsHide: true,
    }
  );
  for (const address of found.split(/\s+/).filter(Boolean))
    connected.add(address);
  await sleep(Math.max(0, Math.min(3000, end - Date.now())));
}
await app.close();
await sleep(2000);

web.close();
web.closeAllConnections();

const requests = new Set();
for (const [, url] of readFileSync(log, 'utf8').matchAll(
  /"(?:url|original_url)":"(\w+:\/\/[^"?]+)/g
))
  requests.add(new URL(url).host);
rmSync(folder, { recursive: true, force: true, maxRetries: 5 });

const own = requests.delete('tauri.localhost');
const outside = [...requests].filter((host) => !host.endsWith('.localhost'));
console.log(`${seconds} seconds, asked outside for:`, outside);
console.log('connected to:', [...connected]);
console.log('the server was open:', visits > 0);
// Without the requests of the page itself, the record was not made.
process.exit(
  isolated && own && visits && !outside.length && !connected.size ? 0 : 1
);
