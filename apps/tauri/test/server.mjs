// Opens a server from the list of libraries and moves a page to it, with both
// programs: `node test/aside.mjs test/server.mjs [folder for pictures]`, as for pages.mjs, and
// after `cargo build --manifest-path server/Cargo.toml`. The server here is a
// small page that takes whatever it is given.
/* global WebSocket */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { strFromU8, unzipSync } from 'fflate';

import { awake, startApp } from './screen.mjs';

const pictures = process.argv[2];
const program = join(
  import.meta.dirname,
  '../server/target/debug/tsuzunowa-server.exe'
);
const folder = mkdtempSync(join(tmpdir(), 'tsuzunowa-server-'));
const moves = join(folder, 'data', 'moves');
const servers = join(folder, 'servers');
process.env.TSUZUNOWA_TEST_SERVER_APP = program;
process.env.TSUZUNOWA_TEST_SERVER_ARGS = `--remote-debugging-port=0 ${awake}`;

// What a page says about itself: one that takes pages, one that keeps none on
// this device, and one from before there were moves.
const kinds = {
  yes: 'tsuzunowaMoves.list(); tsuzunowaMoves.setReceiving(true)',
  'on-demand': 'tsuzunowaMoves.list(); tsuzunowaMoves.setReceiving(false)',
  outdated: '',
};
let kind = 'yes';
const web = createServer(({ url }, response) => {
  if (url === '/app.js') {
    response.setHeader('Content-Type', 'text/javascript');
    return response.end(kinds[kind]);
  }
  // As strict as the real one.
  response.setHeader('Content-Security-Policy', "script-src 'self'");
  response.setHeader('Content-Type', 'text/html');
  response.end(
    '<title>Shared</title><p>The server</p><script src="/app.js"></script>'
  );
});
await new Promise((done) => web.listen(0, 'localhost', done));
const origin = `http://localhost:${web.address().port}`;

const retry = async (work, seconds = 20) => {
  for (const end = Date.now() + seconds * 1000; ; await sleep(100)) {
    try {
      return await work();
    } catch (error) {
      if (Date.now() > end) throw error;
    }
  }
};

/** Runs code in a window of the app that opens servers. */
const evaluate = async (window, expression) => {
  const file = join(servers, 'data', window, 'EBWebView/DevToolsActivePort');
  const port = readFileSync(file, 'utf8').split(/\r?\n/)[0];
  const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const page = pages.find(({ type }) => type === 'page');
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((done) => socket.addEventListener('open', done));
  const answer = new Promise((done) =>
    socket.addEventListener('message', ({ data }) => done(JSON.parse(data)))
  );
  const params = { expression, awaitPromise: true, returnByValue: true };
  socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params }));
  const { result } = await answer;
  socket.close();
  if (result.exceptionDetails)
    throw new Error(result.exceptionDetails.exception?.description);
  return result.result.value;
};
const known = () =>
  JSON.parse(readFileSync(join(servers, 'servers.json'), 'utf8')).servers;

/** It goes on without the app that started it. */
const killServerApp = () =>
  execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      `Get-CimInstance Win32_Process -Filter "Name='tsuzunowa-server.exe' AND ParentProcessId=${app?.child.pid ?? 0}" | ForEach-Object { Stop-Process -Id $_.ProcessId }`,
    ],
    { windowsHide: true }
  );

let app;
const visible = (selector, text) =>
  app.until(`!!(${app.find(selector, text)})`);
const says = (text) =>
  app.until(`document.body.innerText.includes(${JSON.stringify(text)})`);
const picture = (name) =>
  pictures && app.picture(join(pictures, `${name}.png`));

const run = async () => {
  app = await startApp(folder, { port: 9336 });
  await visible('button', 'Add a server…');
  await picture('servers-none');
  await app.click('button', 'Add a server…');
  await retry(async () =>
    assert.equal(
      await evaluate(
        'list',
        `document.querySelector('form').checkVisibility()`
      ),
      true
    )
  );
  await evaluate(
    'list',
    `document.querySelector('#address').value = '${origin}';
     document.querySelector('form button').click()`
  );
  const [{ id }] = await retry(() => known());
  const isOpen = async () =>
    assert.equal(await evaluate(id, 'location.origin'), origin);
  await retry(isOpen);
  await retry(() => assert.equal(known()[0].receives, 'yes'));

  // A person comes back, and it is in the list.
  await app.evaluate(`window.dispatchEvent(new Event('focus'))`);
  const name = origin;
  await visible('button', name);
  await visible('button', 'Edit servers…');
  await picture('servers-one');
  await app.click('button', name);
  await sleep(500);
  await isOpen();
  await app
    .evaluate(
      `window.__TAURI__.core.invoke('server_open', { id: '../x' })
      .then(() => 'opened', (error) => error.code)`
    )
    .then((answer) => assert.equal(answer, 'refused'));

  await app.click('input', 'Name of the new workspace');
  await app.type('試しの書庫');
  await app.click('button', 'Create');
  await app.click('button', 'Home options');
  await app.click('[role=menuitem]', 'Add page');
  await app.click('[role=dialog] input');
  await app.type('来週の予定');
  await app.click('[role=dialog] button[type=submit]');
  await app.until(`!document.querySelector('[role=dialog]')`);
  await visible('.ProseMirror');
  await app.click('.ProseMirror');
  await app.type('予定の本文');
  await sleep(700);

  const move = async () => {
    await app.click('button', 'Page settings');
    await app.click('[role=menuitem]', 'Move to…');
    await app.click('[role=dialog] button', 'Server workspace…');
    await says('1 page');
    await app.click('[role=dialog] button', 'Continue');
    await says('is being moved to a server workspace');
    // The only server there is, so nobody is asked.
    return retry(async () => {
      const [found] = await evaluate(id, 'tsuzunowaMoves.list()');
      assert.equal(found.name, '来週の予定');
      return found;
    });
  };
  const ask = (op, args = '') => evaluate(id, `tsuzunowaMoves.${op}(${args})`);

  // Taken back on the server, after it had begun to write there.
  const first = await move();
  await ask('writeProgress', `'${first.id}', '{}'`);
  assert.equal(await ask('cancel', `'${first.id}'`), 'cancelled');
  await says('was not moved');
  await retry(async () =>
    assert.deepEqual(readdirSync(join(moves, first.id)).sort(), [
      'move.json',
      'progress.json',
      'result.json',
      'target.json',
    ])
  );
  await ask('clean', `'${first.id}'`);
  assert.deepEqual(readdirSync(moves), []);

  // Taken back in the library, before anything was written.
  const second = await move();
  await app.click('button', 'Cancel the move');
  await retry(() => assert.deepEqual(readdirSync(moves), []));
  assert.equal(await ask('isCancelled', `'${second.id}'`), true);
  assert.deepEqual(await ask('list'), []);

  const third = await move();
  const sha256 = createHash('sha256')
    .update(readFileSync(join(moves, third.id, 'pages.zip')))
    .digest('hex');
  const { nodeId } = JSON.parse(
    readFileSync(join(moves, third.id, 'move.json'), 'utf8')
  );
  const ended = await evaluate(
    id,
    `(async () => {
      const id = '${third.id}';
      const bytes = await tsuzunowaMoves.readFile(id, 0, ${third.size});
      // The page of this test is not encrypted, but it is on this device.
      const hash = await crypto.subtle.digest('SHA-256', bytes);
      const sha256 = [...new Uint8Array(hash)]
        .map((byte) => byte.toString(16).padStart(2, '0')).join('');
      return [sha256, await tsuzunowaMoves.finish(id, {
        sha256, workspaceId: 'shared', nodes: { '${nodeId}': 'arrived' },
      })];
    })()`
  );
  assert.deepEqual(ended, [sha256, 'received']);
  await says('It is in the trash here.');
  await picture('servers-arrived');
  await retry(() => assert.deepEqual(readdirSync(moves), []));

  await app.click('button', 'Home options');
  await app.click('[role=menuitem]', 'Add page');
  await app.click('[role=dialog] input');
  await app.type('残るページ');
  await app.click('[role=dialog] button[type=submit]');
  await app.until(`!document.querySelector('[role=dialog]')`);
  const isEditable = () =>
    app.until(`document.querySelector('.ProseMirror')?.isContentEditable`);
  const choose = async () => {
    await isEditable();
    await app.click('button', 'Page settings');
    await app.click('[role=menuitem]', 'Move to…');
    await app.click('[role=dialog] button', 'Server workspace…');
  };
  for (const [next, reason] of [
    ['outdated', 'The server has to be updated'],
    ['on-demand', 'The server shows pages without keeping them'],
  ]) {
    // Nobody knows yet that it changed, so the page is handed over.
    await choose();
    await says('1 page');
    killServerApp();
    kind = next;
    await app.click('[role=dialog] button', 'Continue');
    await says('was not moved. You can change it here again.');
    await says(reason);
    await isEditable();
    assert.deepEqual(readdirSync(moves), []);
    await retry(async () =>
      assert.match(
        await evaluate(
          'list',
          `document.querySelector('#problem').textContent`
        ),
        /“残るページ” was not moved/
      )
    );
    await picture(`servers-${next}-after`);
    assert.equal(known()[0].receives, next);

    // From now on it is said before anything happens.
    await choose();
    await says('Nothing was changed here.');
    await says(reason);
    await picture(`servers-${next}-before`);
    assert.deepEqual(readdirSync(moves), []);

    // It was changed on the server, and the dialog goes on by itself.
    kind = 'yes';
    await app.click('[role=dialog] button', 'Open the list of servers');
    await sleep(500);
    await evaluate(id, 'void location.reload()');
    await says('1 page');
    await app.press('Escape', 'Escape', 27);
    await app.until(`!document.querySelector('[role=dialog]')`);
  }

  // All of it, between the two apps as they are.
  await ask('setReceiving', 'true, true');
  await retry(() => assert.equal(known()[0].workspaces, true));
  const whole = async (state) => {
    const [found] = await ask('listWorkspaces');
    assert.equal(found?.state, state);
    return found;
  };
  await app.click('button', 'Device workspace');
  await app.click('button', 'Move to a server…');
  const asked = await retry(() => whole('asking'));
  assert.equal(asked.name, '試しの書庫');
  assert.equal(asked.nodes, 2);
  assert.equal(asked.file, null);
  await isEditable();
  await assert.rejects(ask('prepare', `'${asked.id}'`));
  await ask('writeProgress', `'${asked.id}', '{}'`);
  await ask('prepare', `'${asked.id}'`);
  const ready = await retry(() => whole('ready'), 30);
  assert.deepEqual(await ask('list'), []);
  await says('This workspace is being moved to localhost');
  const pages = unzipSync(readFileSync(join(moves, asked.id, 'pages.zip')));
  const { spaces, nodes } = JSON.parse(strFromU8(pages['tsuzunowa.json']));
  const received = JSON.stringify({
    sha256: ready.file.sha256,
    workspaceId: 'shared',
    nodes: Object.fromEntries(
      [...spaces, ...nodes].map(({ id }) => [id, `new${id}`])
    ),
  });
  assert.equal(await ask('finish', `'${asked.id}', ${received}`), 'received');
  await visible('button', 'Open on the server');
  await picture('servers-workspace-moved');
  // The page of the server can still find out what to open.
  await whole('received');
  await ask('opened', `'${asked.id}'`);
  await app.evaluate('void location.reload()');
  await visible('button', 'Open on the server');
  await retry(() => assert.deepEqual(readdirSync(moves), []));
  assert.deepEqual(await ask('listWorkspaces'), []);
};

let failure;
try {
  await run();
} catch (error) {
  failure = error;
  await picture('servers-failure');
}
if (app?.problems.length) console.log('reported by the page:', app.problems);
await app?.kill();
killServerApp();
web.close();
console.log(failure ?? 'passed');
if (!failure) {
  // The web views need a moment to let go of their files.
  await sleep(3000);
  rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
}
process.exit(failure ? 1 : 0);
