// Goes between this device and two servers in the one window there is, through
// the list: `node test/aside.mjs test/window.mjs [folder for pictures]`. The
// servers here are small pages in one color, and what is seen is read from a
// picture of the window, as a page can be drawn and still be covered.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

import { awake, evaluateIn, startApp } from './screen.mjs';

const pictures = process.argv[2];
const folder = mkdtempSync(join(tmpdir(), 'tsuzunowa-window-'));
const servers = join(folder, 'servers');
process.env.TSUZUNOWA_TEST_SERVER_ARGS = `--remote-debugging-port=0 ${awake}`;

const COLORS = ['336699', '993366'];
const code = (at) => `
  tsuzunowaMoves.list(); tsuzunowaMoves.setReceiving(true);
  tsuzunowaShell.hasButton();
  window.opened = [];
  tsuzunowaShell.onOpen((to) => opened.push(to));
  tsuzunowaShell.setWorkspaces([
    { userId: 'person${at}us', id: 'shared${at}wc', name: '共有${at}', unread: ${at}, hasUnread: false },
  ], ${at === 0}, 'person${at}us');`;
const webs = COLORS.map((color, at) =>
  createServer(({ url }, response) => {
    if (url === '/app.js') {
      response.setHeader('Content-Type', 'text/javascript; charset=utf-8');
      return response.end(code(at));
    }
    response.setHeader('Content-Security-Policy', "script-src 'self'");
    response.setHeader('Content-Type', 'text/html');
    response.end(
      `<title>Shared ${at}</title><body style="background:#${color}"><input><script src="/app.js"></script>`
    );
  })
);
for (const web of webs)
  await new Promise((done) => web.listen(0, 'localhost', done));
const origins = webs.map((web) => `http://localhost:${web.address().port}`);

const probe = spawn(
  'powershell.exe',
  [
    ...['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'],
    join(import.meta.dirname, 'window.ps1'),
  ],
  { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true }
);
const lines = createInterface({ input: probe.stdout })[Symbol.asyncIterator]();
await lines.next();
const look = async (...words) => {
  probe.stdin.write(`${words.join('\t')}\n`);
  const { value } = await lines.next();
  assert.match(value ?? '', /^= /);
  return value.slice(2);
};

const retry = async (work, seconds = 20) => {
  for (const end = Date.now() + seconds * 1000; ; await sleep(100)) {
    try {
      return await work();
    } catch (error) {
      if (Date.now() > end) throw error;
    }
  }
};
let app;
const known = () =>
  JSON.parse(readFileSync(join(servers, 'servers.json'), 'utf8')).servers;
const inServer = (id, expression) => {
  const file = join(servers, 'data', id, 'EBWebView/DevToolsActivePort');
  const port = readFileSync(file, 'utf8').split(/\r?\n/)[0];
  return evaluateIn(port, () => true, expression);
};
const inList = (expression) => app.inWindow('list.html', expression);

/** The windows of the app that are not only there for Windows. */
const windows = async () =>
  (await look('list', app.child.pid))
    .split('\t')
    .map((line) => line.split('|'))
    .map(([, handle, , , title, state, area]) => ({
      handle,
      title,
      isShown: state === 'shown',
      area: area.split(',').map(Number),
    }))
    .filter(({ area }) => area[2] > 100 && area[3] > 30);
const main = async () => {
  const found = await windows();
  return found
    .filter(({ title, isShown }) => isShown && title !== 'Workspaces')
    .sort((a, b) => Number(a.handle) - Number(b.handle));
};
const colorOf = async ({ handle, area }) =>
  look('color', handle, area[2] >> 1, area[3] >> 1);
const picture = async (name, { handle }) =>
  pictures && look('save', handle, join(pictures, `${name}.png`));
const seesServer = (at) =>
  retry(async () => {
    const [window] = await main();
    assert.equal(await colorOf(window), COLORS[at]);
    assert.equal(window.title, `Shared ${at}`);
  });
const seesDevice = () =>
  retry(async () => {
    const [window] = await main();
    assert.ok(!COLORS.includes(await colorOf(window)));
    assert.match(window.title, /^Device workspace/);
  });

/** Picks what is so called in the list, once it is seen. */
const pick = (name) =>
  retry(async () => {
    const list = (await windows()).find(({ title }) => title === 'Workspaces');
    assert.ok(list?.isShown, 'The list is not seen.');
    const isDone = await inList(`(() => {
      const found = [...document.querySelectorAll('button')].find((e) =>
        (e.getAttribute('aria-label') ?? e.textContent).includes(${JSON.stringify(name)}));
      found?.click();
      return !!found;
    })()`);
    assert.ok(isDone, `Not in the list: ${name}`);
  });
const openFromServer = (id) =>
  inServer(id, 'tsuzunowaShell.openList({ x: 60, y: 60 })');

const add = async (origin) => {
  await app.evaluate(
    `window.__TAURI__.core.invoke('server_open', { id: null })`
  );
  await retry(() =>
    app.inWindow(
      'servers/index.html',
      // It listens from the moment this is there.
      `show.name; document.querySelector('#address').value = '${origin}';
       document.querySelector('form button').click()`
    )
  );
};

const run = async () => {
  app = await startApp(folder, { port: 9342 });
  await app.click('input', 'Name of the new workspace');
  await app.type('手元の書庫');
  await app.click('button', 'Create');
  await app.until(`!!(${app.find('button', 'Home options')})`);
  await add(origins[0]);
  await seesServer(0);
  const first = await retry(() => known()[0].id);
  await picture('window-server', (await main())[0]);

  // The page of a server has none of what the page of this device has.
  assert.deepEqual(
    await inServer(
      first,
      `[typeof __TAURI__, typeof __TAURI_INTERNALS__, typeof ipc,
        Object.keys(tsuzunowaShell).sort().join()]`
    ),
    [
      'undefined',
      'undefined',
      'undefined',
      'hasButton,onOpen,openList,setWorkspaces',
    ]
  );

  // Its list has this device in it, and it gets to know nothing of that.
  await inServer(
    first,
    `window.heard = [];
     chrome.webview.addEventListener('message', ({ data }) => heard.push(data));
     void 0`
  );
  await openFromServer(first);
  const text = await retry(async () => {
    const text = await inList('document.body.innerText');
    assert.match(text, /Device workspaces[^]*手元の書庫[^]*Servers[^]*共有0/);
    return text;
  });
  assert.match(text, /Only you can open these, and only on this device\./);
  assert.match(text, /For working with others\./);
  await retry(async () => {
    const list = (await windows()).find(({ title }) => title === 'Workspaces');
    assert.ok(list?.isShown);
    await picture('window-list', list);
  });
  assert.deepEqual(await inServer(first, 'heard'), []);
  await pick('手元の書庫');
  await seesDevice();
  await picture('window-device', (await main())[0]);

  // One click each way, and what was open is still there.
  await inServer(first, `document.querySelector('input').value = '書きかけ'`);
  await app.click('.workspace-sidebar button', '手');
  await pick('共有0');
  await seesServer(0);
  assert.equal(
    await inServer(first, `document.querySelector('input').value`),
    '書きかけ'
  );
  await retry(async () =>
    assert.deepEqual(await inServer(first, 'opened'), ['/workspace/person0us'])
  );

  // A second one. Neither learns of the other.
  await add(origins[1]);
  await seesServer(1);
  const second = await retry(() => known()[1].id);
  await openFromServer(second);
  await retry(async () => {
    const names = await inList(
      `[...document.querySelectorAll('button')].map((e) => e.getAttribute('aria-label')).filter(Boolean)`
    );
    // Only where somebody may create one.
    assert.deepEqual(names, [
      'New device workspace',
      `New workspace on ${origins[0]}`,
    ]);
  });
  await pick('共有0');
  await seesServer(0);

  // No command of the list answers the page of this device, or the other way.
  const refused = (command) =>
    `window.__TAURI__.core.invoke('${command}', { height: 1, path: '' }).then(() => 'answered', String)`;
  assert.equal(
    await app.evaluate(refused('list_state')),
    'Not from this window.'
  );
  assert.equal(await inList(refused('file_list')), 'Not from this window.');
  assert.equal(await inList(refused('data_folder')), 'Not from this window.');

  // Only somebody who asks for it gets another window.
  assert.equal((await main()).length, 1);
  await inList(`window.__TAURI__.core.invoke('list_go', { to: {
    kind: 'server', id: '${second}', userId: 'person1us', inNewWindow: true } })`);
  await retry(async () => {
    const found = await main();
    assert.equal(found.length, 2);
    const colors = await Promise.all([colorOf(found[0]), colorOf(found[1])]);
    assert.deepEqual(colors.sort(), [...COLORS].sort());
  });

  // The next start goes on with the server that was seen.
  assert.deepEqual(app.problems, []);
  await app.kill();
  await sleep(1500);
  app = await startApp(folder, { port: 9342 });
  await seesServer(0);
  assert.equal((await main()).length, 1);
  // A server that is gone leaves this device to be seen.
  await app.evaluate(
    `window.__TAURI__.core.invoke('test_close_server', { id: '${first}' })`
  );
  await seesDevice();
};

let failure;
try {
  await run();
} catch (error) {
  failure = error;
  const windows = app ? await main().catch(() => []) : [];
  for (const [at, window] of windows.entries())
    await picture(`window-failure-${at}`, window);
}
if (app?.problems.length) console.log('reported by the page:', app.problems);
await app?.kill();
probe.stdin.end();
for (const web of webs) {
  web.close();
  web.closeAllConnections();
}
console.log(failure ?? 'passed');
if (!failure) {
  // The web views need a moment to let go of their files.
  await sleep(3000);
  rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
}
process.exit(failure ? 1 : 0);
