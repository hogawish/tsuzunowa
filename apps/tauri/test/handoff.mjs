// Moves a page to a shared workspace, up to where the app that opens a server
// takes over, and answers in its place. `node test/aside.mjs test/handoff.mjs`, as for
// pages.mjs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { strFromU8, unzipSync } from 'fflate';

import { startApp } from './screen.mjs';

const pictures = process.argv[2];
const folder = mkdtempSync(join(tmpdir(), 'tsuzunowa-handoff-'));
const moves = join(folder, 'data', 'moves');
let app;
const picture = (name) =>
  pictures && app.picture(join(pictures, `${name}.png`));
const visible = (selector, text) =>
  app.until(`!!(${app.find(selector, text)})`);
const gone = (selector, text) => app.until(`!(${app.find(selector, text)})`);
const says = (text) =>
  app.until(`document.body.innerText.includes(${JSON.stringify(text)})`);
const isEditable = (value) =>
  app.until(
    `document.querySelector('.ProseMirror')?.isContentEditable === ${value}`
  );
const open = (name) => app.click('.sidebar-row a, .sidebar-row, a', name);
const create = async (name) => {
  await app.click('button', 'Home options');
  await app.click('[role=menuitem]', 'Add page');
  await app.click('[role=dialog] input');
  await app.type(name);
  await app.click('[role=dialog] button[type=submit]');
  await gone('[role=dialog]');
  await visible('.ProseMirror');
  await app.click('.ProseMirror');
  await app.type(`${name}の本文`);
  await sleep(700);
};
/** Puts a folder with an attachment, and a database, into the open page. */
const fill = (rows) =>
  app.evaluate(`(async () => {
    const api = window.colanode;
    const [{ userId }] = await api.executeQuery({ type: 'workspace.list' });
    const [page] = await api.executeQuery({
      type: 'node.list', userId, sorts: [],
      filters: [{ field: ['name'], operator: 'eq', value: '古い資料' }],
    });
    const last = '0123456789abcdefghjkmnpqrstvwxyz';
    let made = 0;
    // An id is a time, a random part, and what it is the id of.
    const newId = (kind) => {
      let count = made++, tail = '';
      for (let at = 0; at < 6; at++, count = Math.floor(count / 32))
        tail = last[count % 32] + tail;
      return page.id.slice(0, 20) + tail + kind;
    };
    const create = async (kind, parentId, attributes) => {
      const nodeId = newId(kind);
      const result = await api.executeMutation({
        type: 'node.create', userId, nodeId,
        attributes: { parentId, ...attributes },
      });
      if (!result.success) throw new Error(result.error.message);
      return nodeId;
    };
    const holder = await create('fl', page.id, { type: 'folder', name: 'まとめ' });
    const temp = await api.saveTempFile(
      new File(['添付の中身'], '添付.txt', { type: 'text/plain' }));
    const file = await api.executeMutation({
      type: 'file.create', userId, parentId: holder, tempFileId: temp.id });
    if (!file.success) throw new Error(file.error.message);
    const databaseId = await create('db', page.id, {
      type: 'database', name: '一覧', fields: {} });
    for (let row = 0; row < ${rows}; row++)
      await create('rc', databaseId, {
        type: 'record', name: '行' + row, databaseId, fields: {} });
  })()`);
/** Moves the open page, and gives the folder it waits in. */
const move = async (name, counts = '1 page') => {
  const before = existsSync(moves) ? readdirSync(moves) : [];
  await app.click('button', 'Page settings');
  await app.click('[role=menuitem]', 'Move to…');
  await app.click('[role=dialog] button', 'Server workspace…');
  await says(counts);
  await picture(`handoff-${name}`);
  const start = performance.now();
  await app.click('[role=dialog] button', 'Continue');
  await app.until(`!document.querySelector('[role=dialog]')`, 300);
  console.log(name, `${Math.round(performance.now() - start)} ms`);
  await says('is being moved to a server workspace');
  await isEditable(false);
  const id = readdirSync(moves).find((id) => !before.includes(id));
  return join(moves, id);
};
const read = (path) => JSON.parse(readFileSync(path, 'utf8'));

const run = async () => {
  // Nothing is offered while there is no app to take it.
  app = await startApp(folder, { port: 9335 });
  await app.click('input', 'Name of the new workspace');
  await app.type('試しの書庫');
  await app.click('button', 'Create');
  await visible('button', 'Home options');
  await create('来週の予定');
  await create('古い資料');
  await app.click('button', 'Page settings');
  await app.click('[role=menuitem]', 'Move to…');
  await visible('[role=dialog] li button', '来週の予定');
  await sleep(300);
  await gone('[role=dialog] button', 'Server workspace…');
  await app.close();

  // Any program does here. It is started, and what it does is played below.
  process.env.TSUZUNOWA_TEST_SERVER_APP = process.execPath;
  mkdirSync(join(folder, 'servers'));
  writeFileSync(
    join(folder, 'servers/servers.json'),
    JSON.stringify({
      servers: [{ id: 'a', origin: 'https://example.test', receives: 'yes' }],
    })
  );
  app = await startApp(folder, { port: 9335 });
  await visible('button', 'Home options');

  await open('古い資料');
  const first = await move('first');
  const pages = readFileSync(join(first, 'pages.zip'));
  const { file, name, nodeId } = read(join(first, 'move.json'));
  assert.equal(name, '古い資料');
  assert.equal(file.size, pages.length);
  assert.equal(file.sha256, createHash('sha256').update(pages).digest('hex'));
  const manifest = JSON.parse(strFromU8(unzipSync(pages)['tsuzunowa.json']));
  assert.equal(manifest.source.origin, 'http://tauri.localhost');
  assert.equal(manifest.nodes[0].id, nodeId);
  assert.match(JSON.stringify(manifest.nodes[0].body), /古い資料の本文/);
  await picture('handoff-waiting');

  // It can be taken back, also after a restart.
  await app.kill();
  app = await startApp(folder, { port: 9335 });
  await visible('button', 'Home options');
  await open('古い資料');
  await says('is being moved to a server workspace');
  await isEditable(false);
  await app.click('button', 'Cancel the move');
  await says('was not moved');
  await isEditable(true);
  assert.deepEqual(readdirSync(moves), []);
  await app.click('.ProseMirror');
  await app.type('続き');
  await says('続き');
  await sleep(700);

  const rows = Number(process.env.ROWS ?? 20);
  await fill(rows);
  const second = await move('second', `${rows.toLocaleString('en')} rows`);
  const waiting = read(join(second, 'move.json'));
  const held = unzipSync(readFileSync(join(second, 'pages.zip')));
  const all = JSON.parse(strFromU8(held['tsuzunowa.json']));
  assert.equal(all.nodes.length, rows + 3);
  assert.deepEqual(
    all.files.map((file) => [file.name, strFromU8(held[file.path])]),
    [['添付.txt', '添付の中身']]
  );
  writeFileSync(
    join(second, 'result.json'),
    JSON.stringify({
      format: 'tsuzunowa-move-result',
      version: 1,
      id: waiting.id,
      result: 'received',
      at: new Date().toISOString(),
      sha256: waiting.file.sha256,
      origin: 'https://example.test',
      workspaceId: 'shared',
      nodes: Object.fromEntries(all.nodes.map(({ id }) => [id, `new${id}`])),
    })
  );
  await says('It is in the trash here.');
  await picture('handoff-arrived');
  await gone('.sidebar-row a, .sidebar-row, a', '古い資料');
  await app.until(
    `!document.body.innerText.includes('is being moved to a server workspace')`
  );
  assert.deepEqual(readdirSync(moves), []);
  await open('来週の予定');
  await says('来週の予定の本文');
  await isEditable(true);
  await app.click('button', 'Show settings navigation');
  await app.click('a', 'Trash');
  await visible('button', 'Put back 古い資料');
};

let failure;
try {
  await run();
} catch (error) {
  failure = error;
  await picture('handoff-failure');
}
if (app?.problems.length) console.log('reported by the page:', app.problems);
await app?.kill();
console.log(failure ?? 'passed');
if (!failure) {
  // The web view needs a moment to let go of its files.
  await sleep(2000);
  rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
}
process.exit(failure ? 1 : 0);
