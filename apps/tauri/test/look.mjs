// What tells a workspace on this device apart, how one is created with daily
// copies, and what a tsuzunowa: link leads to: `node test/aside.mjs test/look.mjs`, as for
// pages.mjs.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { startApp } from './screen.mjs';

const pictures = process.argv[2];
const folder = mkdtempSync(join(tmpdir(), 'tsuzunowa-look-'));
const copies = join(folder, 'copies');
mkdirSync(copies);
let app;
const picture = (name) =>
  pictures && app.picture(join(pictures, `${name}.png`));
const visible = (selector, text) =>
  app.until(`!!(${app.find(selector, text)})`);
const says = (text) =>
  app.until(`document.body.innerText.includes(${JSON.stringify(text)})`);
const field = 'Name of the new workspace';
const create = async (name) => {
  await app.click('input', field);
  await app.type(name);
};
const windowTitle = () =>
  execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      `(Get-Process -Id ${app.child.pid}).MainWindowTitle`,
    ],
    { windowsHide: true }
  )
    .toString()
    .trim();
const line = `[...document.querySelectorAll('[aria-hidden]')].some((e) =>
  e.offsetHeight === 3 && e.offsetWidth === innerWidth && e.getBoundingClientRect().top === 0
  && e.textContent === 'Device')`;

const run = async () => {
  app = await startApp(folder, { port: 9341 });
  await visible('input', field);
  await says('Only you can open these, and only on this device.');
  assert.equal(await app.evaluate(line), false);
  await create('打ち合わせの記録');
  await says('Copy to a folder every day');
  await app.evaluate(
    `window.__TAURI__.core.invoke('test_choose', { path: ${JSON.stringify(copies)} })`
  );
  await app.click('button[role=checkbox]');
  await says(copies);
  await picture('look-create');
  await app.click('button', 'Create');
  await visible('button', 'Device workspace');
  assert.equal(readdirSync(copies).length, 1, 'The first copy is there.');

  assert.equal(await app.evaluate(line), true);
  assert.equal(
    await app.evaluate('document.title'),
    'Device workspace · Tsuzunowa'
  );
  assert.match(windowTitle(), /^Device workspace .+ Tsuzunowa$/);
  await sleep(500);
  await picture('look-home');
  // The label lies over the tabs when there are many, but not over their names,
  // and does not keep anybody from clicking them.
  for (let count = 0; count < 5; count++)
    await app.click('button[title="Add new tab"]');
  assert.deepEqual(
    await app.evaluate(`(() => {
      const label = [...document.querySelectorAll('[aria-hidden] > span')]
        .find((e) => e.textContent === 'Device');
      const { x, width, bottom } = label.getBoundingClientRect();
      const below = document.elementFromPoint(x + width / 2, bottom - 2);
      return [bottom, !!below.closest('.app-drag-region')];
    })()`),
    [14, true]
  );
  await sleep(500);
  await picture('look-tabs');
  await app.click('button', 'Device workspace');
  await says('Copied every day. Last copy');
  await sleep(300);
  await picture('look-mark');
  await app.press('Escape', 'Escape', 27);
  await app.click('.workspace-sidebar button', '打');
  for (let tries = 0; ; tries++) {
    const text = await app
      .inWindow('list.html', 'document.body.innerText')
      .catch(() => '');
    if (/Device workspaces[^]*打ち合わせの記録[^]*Servers/.test(text)) break;
    assert.ok(tries < 100, text);
    await sleep(100);
  }
  await app.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-color-scheme', value: 'dark' }],
  });
  await app.until(`document.documentElement.classList.contains('dark')`);
  await sleep(300);
  await picture('look-dark');
  await app.close();
  app = undefined;

  // The next start goes on where it was, but a link asks for the first screen.
  // The address a page wrote has no say.
  app = await startApp(folder, {
    port: 9341,
    start: ['--start', 'tsuzunowa:open?name=x'],
  });
  await visible('input', field);
  assert.equal(await app.evaluate('document.activeElement.placeholder'), field);
  assert.equal(await app.evaluate('document.activeElement.value'), '');
  assert.equal(windowTitle(), 'Tsuzunowa');
  await picture('look-start');
  await app.type('二つめ');
  await app.press('Enter');
  await visible('button', 'Device workspace');
  assert.deepEqual(app.problems, []);
};

try {
  await run();
  console.log('passed');
} catch (error) {
  console.error(error, app?.problems);
  if (app) await picture('look-failure');
  process.exitCode = 1;
} finally {
  await app?.close();
  await sleep(500);
  rmSync(folder, { recursive: true, force: true, maxRetries: 20 });
}
