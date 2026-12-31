// Uses the app as a person would: `node test/aside.mjs test/pages.mjs`, after `vite build`
// and `cargo build`. Pictures go to the folder given as the first argument.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { startApp } from './screen.mjs';

const pictures = process.argv[2];
const folder = mkdtempSync(join(tmpdir(), 'tsuzunowa-pages-'));
const times = {};
let app;
const measure = async (name, work) => {
  const start = performance.now();
  await work();
  times[name] = `${Math.round(performance.now() - start)} ms`;
};
const picture = (name) =>
  pictures && app.picture(join(pictures, `${name}.png`));
const visible = (selector, text) =>
  app.until(`!!(${app.find(selector, text)})`);
const text = (selector) =>
  app.evaluate(`document.querySelector(${JSON.stringify(selector)}).innerText`);
const create = async (kind, name) => {
  await app.click('button', 'Home options');
  await app.click('[role=menuitem]', `Add ${kind}`);
  await app.click('[role=dialog] input');
  await app.type(name);
  await app.click('[role=dialog] button[type=submit]');
};
const newLibrary = async (name) => {
  await app.click('input', 'Name of the new workspace');
  await app.type(name);
  await app.click('button', 'Create');
  await visible('button', 'Home options');
};

const run = async () => {
  await measure('first start', async () => {
    app = await startApp(folder);
    await visible('input', 'Name of the new workspace');
  });
  await measure('create a library', () => newLibrary('試しの書庫'));

  await measure('create a page', async () => {
    await create('page', '来週の予定');
    await visible('.ProseMirror');
  });
  await app.click('.ProseMirror');
  await app.type('最初の行');
  await app.press('Enter');
  const line = 'The quick brown fox jumps over the lazy dog.';
  await measure(`type ${line.length} letters`, async () => {
    for (const letter of line) await app.type(letter);
  });
  await app.press('Enter');

  // A picture is pasted, stored and shown from the disk.
  await app.evaluate(`(async () => {
    const canvas = new OffscreenCanvas(320, 120);
    const context = canvas.getContext('2d');
    context.fillStyle = 'teal';
    context.fillRect(0, 0, 320, 120);
    const file = new File([await canvas.convertToBlob()], '絵.png', { type: 'image/png' });
    const clipboardData = new DataTransfer();
    clipboardData.items.add(file);
    document.querySelector('.ProseMirror').dispatchEvent(
      new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  })()`);
  const shown = `[...document.querySelectorAll('.ProseMirror img')].some((e) => e.naturalWidth === 320)`;
  await app.until(shown);
  await sleep(700);
  await picture('page');

  // Saved to a place outside the library.
  const saved = join(folder, '保存.png');
  await app.click('.ProseMirror img');
  await app.evaluate(
    `window.__TAURI__.core.invoke('test_choose', { path: ${JSON.stringify(saved)} })`
  );
  await app.click('button', 'Save');
  await app.until(`document.body.innerText.includes('File saved')`);
  assert.ok(statSync(saved).size > 100);
  await app.press('Escape', 'Escape', 27);
  await app.until(`!document.querySelector('[role=dialog]')`);

  await measure('create a database', async () => {
    await create('database', '作業の一覧');
    await visible('button, div', 'Add record');
  });
  await app.click('button, div', 'Add record');
  await sleep(1000);
  await picture('record');
  const before = await app.evaluate('document.body.innerText');

  // Ended without a warning, right after a change.
  await app.click('.sidebar-row a, .sidebar-row, a', '来週の予定');
  await visible('.ProseMirror');
  await app.click('.ProseMirror p', '最初の行');
  await app.press('End', 'End', 35);
  await app.type(' と続き');
  await sleep(1000);
  await app.kill();

  await measure('open again', async () => {
    app = await startApp(folder);
    await visible('.ProseMirror p', '最初の行 と続き');
  });
  assert.match(await text('.ProseMirror'), new RegExp(line));
  await app.until(shown);
  await picture('again');

  // Another library shows nothing of the first one.
  await app.click('.workspace-sidebar button', '試');
  await app.click('[role=menuitem]', 'All workspaces');
  await visible('button', '試しの書庫');
  await newLibrary('別の書庫');
  await sleep(500);
  assert.doesNotMatch(
    await app.evaluate('document.body.innerText'),
    /来週の予定/
  );
  await app.close();
  app = await startApp(folder);
  await visible('button', 'Home options');
  assert.doesNotMatch(
    await app.evaluate('document.body.innerText'),
    /来週の予定/
  );
  return before;
};

let failure;
try {
  await run();
} catch (error) {
  failure = error;
  await picture('failure');
}
if (app?.problems.length) console.log('reported by the page:', app.problems);
await app?.kill();
console.table(times);
console.log(failure ?? 'passed');
if (failure) writeFileSync(join(folder, 'failure.txt'), String(failure));
else {
  // The web view needs a moment to let go of its files.
  await sleep(2000);
  rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
}
process.exit(failure ? 1 : 0);
