// Uses the installed app: `node test/installed.mjs write`, and after it was
// installed again `node test/installed.mjs read`. It writes to the libraries
// of whoever runs it, so it only runs on a build machine.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { startApp } from './screen.mjs';

assert.ok(
  process.env.CI && process.env.TSUZUNOWA_PROGRAM,
  'Not a build machine.'
);
const step = process.argv[2];
// A temporary folder can have a short name, which dialogs write out.
const folder = realpathSync.native(
  mkdtempSync(join(tmpdir(), 'tsuzunowa-installed-'))
);
let app = await startApp(folder);

const visible = (selector, text) =>
  app.until(`!!(${app.find(selector, text)})`, 30);
const says = (text) =>
  app.until(`document.body.innerText.includes(${JSON.stringify(text)})`, 30);
const open = (name) => app.click('.sidebar-row a, .sidebar-row, a', name);
const create = async (kind, name) => {
  await app.click('button', 'Home options');
  await app.click('[role=menuitem]', `Add ${kind}`);
  await app.click('[role=dialog] input');
  await app.type(name);
  await app.click('[role=dialog] button[type=submit]');
  await app.until(`!document.querySelector('[role=dialog]')`);
};
/** Puts a path into the real dialog of Windows, once it opens. */
const answer = async (path) => {
  const script = join(import.meta.dirname, 'answer-dialog.ps1');
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script];
  const child = spawn(
    'powershell.exe',
    [...args, '-Id', app.child.pid, '-Path', path],
    { stdio: 'inherit' }
  );
  const code = await new Promise((done) => child.once('exit', done));
  assert.equal(code, 0, 'The dialog was not answered.');
};
const hasEverything = async () => {
  await open('作業の一覧');
  await visible('button, div', 'Add record');
  await open('来週の予定');
  await visible('.ProseMirror p', '入れ直しても残る本文');
};
const problems = [];
const close = async () => {
  problems.push(...app.problems);
  await app.close();
};
const done = (text) => console.log(`ok: ${text}`);

const write = async () => {
  await app.click('input', 'Name of the new workspace');
  await app.type('試しの書庫');
  await app.click('button', 'Create');
  await visible('button', 'Home options');
  await create('database', '作業の一覧');
  await visible('button, div', 'Add record');
  await create('page', '来週の予定');
  await visible('.ProseMirror');
  await app.click('.ProseMirror');
  await app.type('入れ直しても残る本文');
  await sleep(1000);
  done('made a library, a page and a database');

  await close();
  app = await startApp(folder);
  await visible('button', 'Home options');
  await hasEverything();
  done('they are there after closing and opening');

  // What tests use to answer dialogs must not be in a release build.
  const refused = await app.evaluate(
    `window.__TAURI__.core.invoke('test_choose', { path: 'C:/x' }).then(() => null, String)`
  );
  assert.match(refused ?? 'It was allowed.', /not found/);

  let file = join(folder, '控え.zip');
  await app.click('button', 'Show settings navigation');
  await app.click('a', 'General');
  // The button waits for this.
  await says('Last exported: never');
  await app.click('button', 'Export…');
  await answer(file);
  await says('The workspace was exported.');
  // Where Windows hides the endings of files, the dialog may keep to the place
  // and the name it came up with.
  if (!existsSync(file)) {
    const documents = join(homedir(), 'Documents');
    const name = readdirSync(documents).find((name) =>
      /^試しの書庫 .*\.zip$/.test(name)
    );
    assert.ok(name, 'The exported file is nowhere.');
    file = join(documents, name);
  }
  console.log('saved as', file);
  done(`exported ${statSync(file).size} bytes`);

  await app.click('button', 'Show Spaces navigation');
  await create('page', '消える予定');
  await app.click('.workspace-sidebar button', '試');
  await app.click('[role=menuitem]', 'All workspaces');
  await app.click('button', 'Restore from an exported file…');
  await answer(file);
  await app.click('[role=alertdialog] button', 'Use the one in the file');
  await visible('button', 'Home options');
  await hasEverything();
  assert.doesNotMatch(
    await app.evaluate('document.body.innerText'),
    /消える予定/
  );
  done('restored it from the file');
};

let failure;
try {
  if (step === 'write') await write();
  else {
    await visible('button', 'Home options');
    await hasEverything();
    done('the library is there after installing again');
  }
} catch (error) {
  failure = error;
  const text = await app.evaluate('document.body.innerText').catch(() => '');
  console.log(text.slice(0, 2000));
}
await close();
if (problems.length) console.log('reported by the page:', problems);
console.log(failure ?? `${step} passed`);
process.exit(failure || problems.length ? 1 : 0);
