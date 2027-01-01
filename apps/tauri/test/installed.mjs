// Uses the installed app: `node test/installed.mjs write`, and after it was
// installed again `node test/installed.mjs read`. To update from 0.0.3, it is
// `old` with that one and `updated` with the new one. It writes to the libraries
// of whoever runs it, so it only runs on a build machine.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { serversOf, startApp } from './screen.mjs';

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
  app = undefined;
};
const done = (text) => console.log(`ok: ${text}`);

const make = async () => {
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
};

const write = async () => {
  await make();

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
  await app.pick('試', 'Manage workspaces…');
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

// Its page says what an earlier visit left in the web view.
const origin = 'http://localhost:19719';
const serve = async () => {
  const said = [];
  const server = createServer((request, response) => {
    if (request.url.startsWith('/had/')) said.push(request.url.slice(5));
    response.setHeader('Content-Type', 'text/html');
    response.end(
      `<title>Server</title><script>
        const had = localStorage.kept ?? 'nothing';
        localStorage.kept = 'this';
        if (location.pathname === '/') fetch('/had/' + had);
      </script>`
    );
  });
  await new Promise((done) => server.listen(19719, 'localhost', done));
  return async () => {
    for (let tries = 0; !said.length; tries++) {
      assert.ok(tries < 300, 'The server was not opened.');
      await sleep(100);
    }
    return said[0];
  };
};

/** 0.0.3 opened servers with a second program, which is left open here. */
const connect = async () => {
  const visited = await serve();
  mkdirSync(serversOf(folder), { recursive: true });
  writeFileSync(
    join(serversOf(folder), 'servers.json'),
    JSON.stringify({ servers: [{ id: 'a', origin }] })
  );
  const second = join(
    dirname(process.env.TSUZUNOWA_PROGRAM),
    'tsuzunowa-server.exe'
  );
  spawn(second, ['--server', 'a'], { detached: true, stdio: 'ignore' }).unref();
  assert.equal(await visited(), 'nothing');
  // The web view writes it to the disk after some seconds.
  await sleep(10_000);
  done('the second program opened a server');
};

const isConnected = async () => {
  const visited = await serve();
  const servers = await app.evaluate(
    `window.__TAURI__.core.invoke('servers_list')`
  );
  assert.deepEqual(
    servers.map((server) => [server.id, server.origin]),
    [['a', origin]]
  );
  app.keepFromServers();
  await app.evaluate(
    `window.__TAURI__.core.invoke('server_open', { id: 'a' })`
  );
  assert.equal(await visited(), 'this');
  done('the server is in the list, with what it kept on this device');
};

let failure;
try {
  if (step === 'write') await write();
  else if (step === 'old') {
    await make();
    await close();
    await connect();
  } else {
    await visible('button', 'Home options');
    await hasEverything();
    done('the library is there after installing again');
    if (step === 'updated') await isConnected();
  }
} catch (error) {
  failure = error;
  const text = await app?.evaluate('document.body.innerText').catch(() => '');
  console.log(text?.slice(0, 2000));
}
if (app) await close();
if (problems.length) console.log('reported by the page:', problems);
console.log(failure ?? `${step} passed`);
process.exit(failure || problems.length ? 1 : 0);
