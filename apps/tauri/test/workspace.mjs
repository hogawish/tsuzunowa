// Moves a whole workspace, and plays the part of the app that opens a server.
// `node test/aside.mjs test/workspace.mjs`, as for pages.mjs.
import assert from 'node:assert/strict';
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
const folder = mkdtempSync(join(tmpdir(), 'tsuzunowa-workspace-'));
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
const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
const write = (path, value) => writeFileSync(path, JSON.stringify(value));
const until = async (is, seconds = 15) => {
  for (let left = seconds * 10; !is(); left--) {
    assert.ok(left > 0, `Timed out: ${is}`);
    await sleep(100);
  }
};
const setServer = (workspaces) =>
  write(join(folder, 'servers/servers.json'), {
    servers: [
      {
        id: 'a',
        origin: 'https://example.test',
        receives: 'yes',
        workspaces,
      },
    ],
  });
const openMark = () => app.click('button', 'Device workspace');
const ask = async () => {
  await openMark();
  await visible('button', 'Move to a server…');
  await picture('workspace-ways');
  await app.click('button', 'Move to a server…');
};
/** Has the other app start the move, and gives what it was handed. */
const start = async (id) => {
  const place = join(moves, id);
  write(join(place, 'target.json'), { origin: 'https://example.test' });
  write(join(place, 'progress.json'), {});
  write(join(place, 'start.json'), {});
  await until(() => existsSync(join(place, 'move.json')), 30);
  const pages = unzipSync(readFileSync(join(place, 'pages.zip')));
  return {
    place,
    move: read(join(place, 'move.json')),
    manifest: JSON.parse(strFromU8(pages['tsuzunowa.json'])),
  };
};

const run = async () => {
  process.env.TSUZUNOWA_TEST_SERVER_APP = process.execPath;
  mkdirSync(join(folder, 'servers'));
  setServer(false);
  app = await startApp(folder, { port: 9336 });
  await app.click('input', 'Name of the new workspace');
  await app.type('試しの書庫');
  await app.click('button', 'Create');
  await app.click('button', 'Home options');
  await app.click('[role=menuitem]', 'Add page');
  await app.click('[role=dialog] input');
  await app.type('来週の予定');
  await app.click('[role=dialog] button[type=submit]');
  await gone('[role=dialog]');
  await visible('.ProseMirror');
  await app.click('.ProseMirror');
  await app.type('打ち合わせは火曜');
  await sleep(700);

  // A server that takes pages only.
  await ask();
  await says('Nothing was changed here.');
  await picture('workspace-outdated');
  assert.ok(!existsSync(moves) || readdirSync(moves).length === 0);
  await app.click('[role=dialog] button', 'Close');

  // Nothing is held until somebody approved it and the move was started.
  setServer(true);
  await app.press('Escape', 'Escape', 27);
  await gone('button', 'Move to a server…');
  await ask();
  await until(() => existsSync(moves) && readdirSync(moves).length === 1);
  const [first] = readdirSync(moves);
  assert.deepEqual(readdirSync(join(moves, first)), ['workspace.json']);
  await isEditable(true);
  const { move, manifest } = await start(first);
  assert.equal(move.kind, 'workspace');
  assert.deepEqual(
    [...manifest.spaces, ...manifest.nodes].map(({ name }) => name),
    ['Home', '来週の予定']
  );
  assert.match(JSON.stringify(manifest.nodes), /打ち合わせは火曜/);
  await says('This workspace is being moved to example.test.');
  await isEditable(false);
  await picture('workspace-waiting');

  // It can be taken back, also after a restart.
  await app.kill();
  app = await startApp(folder, { port: 9336 });
  await says('This workspace is being moved to example.test.');
  await app.click('button', 'Cancel the move');
  await says('was not moved');
  await isEditable(true);

  await ask();
  await until(() => readdirSync(moves).some((id) => id !== first));
  const second = readdirSync(moves).find((id) => id !== first);
  const next = await start(second);
  write(join(next.place, 'result.json'), {
    format: 'tsuzunowa-move-result',
    version: 1,
    id: second,
    result: 'received',
    at: new Date().toISOString(),
    sha256: next.move.file.sha256,
    origin: 'https://example.test',
    workspaceId: 'shared',
    nodes: Object.fromEntries(
      [...next.manifest.spaces, ...next.manifest.nodes].map(({ id }) => [
        id,
        `new${id}`,
      ])
    ),
  });
  // The first screen, with the workspace in its trash.
  await says('Moved to example.test.');
  await visible('button', 'Open on the server');
  await picture('workspace-moved');
  await app.click('button', 'Restore 試しの書庫');
  await says('The one on the server stays as it is.');
  await picture('workspace-restore');
  await app.click('[role=alertdialog] button', 'Restore');
  await visible('button', 'Home options');
  await app.click('.sidebar-row a, .sidebar-row, a', '来週の予定');
  await says('打ち合わせは火曜');
  await isEditable(true);
};

let failure;
try {
  await run();
} catch (error) {
  failure = error;
  await picture('workspace-failure');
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
