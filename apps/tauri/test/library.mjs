// Uses what is done with a library as a whole: moving, saving, exporting,
// the trash, and the ways back. `node test/aside.mjs test/library.mjs`, as for pages.mjs.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { startApp } from './screen.mjs';

const pictures = process.argv[2];
const folder = mkdtempSync(join(tmpdir(), 'tsuzunowa-library-'));
let app;
const picture = (name) =>
  pictures && app.picture(join(pictures, `${name}.png`));
const visible = (selector, text) =>
  app.until(`!!(${app.find(selector, text)})`);
const gone = (selector, text) => app.until(`!(${app.find(selector, text)})`);
const shown = () => app.evaluate('document.body.innerText');
const says = (text) =>
  app.until(`document.body.innerText.includes(${JSON.stringify(text)})`);
/** Answers the next file dialog, which a test cannot click. */
const answer = (path) =>
  app.evaluate(
    `window.__TAURI__.core.invoke('test_choose', { path: ${JSON.stringify(path)} })`
  );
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
  await sleep(400);
};
const open = (name) => app.click('.sidebar-row a, .sidebar-row, a', name);
const settings = async (name) => {
  await app.click('button', 'Show settings navigation');
  await app.click('a', name);
};
const spaces = () => app.click('button', 'Show Spaces navigation');
const remove = async (name) => {
  await open(name);
  await app.click('button', 'Page settings');
  await app.click('[role=menuitem]', 'Delete');
  await says('It goes to the trash');
  await app.click('[role=alertdialog] button', 'Delete');
  await gone('[role=alertdialog]');
  await gone('.sidebar-row a, .sidebar-row, a', name);
};

const run = async () => {
  app = await startApp(folder, { port: 9334 });
  await app.click('input', 'Name of the new workspace');
  await app.type('試しの書庫');
  await app.click('button', 'Create');
  await visible('button', 'Home options');
  await create('来週の予定');
  await create('古い資料');

  await app.click('button', 'Search page and record contents');
  await visible('[role=dialog] input[aria-label="Text to search for"]');
  await app.click('[role=dialog] input[aria-label="Text to search for"]');
  await app.type('予定の本');
  assert.doesNotMatch(await shown(), /server connection|offline/);
  await app.click('[role=dialog] button[type=submit]');
  await visible('[role=dialog] a', '来週の予定来週の予定の本文');
  await picture('search');
  await app.click('[role=dialog] a', '来週の予定来週の予定の本文');
  await gone('[role=dialog]');
  await open('古い資料');

  // Nothing is offered that a server would have to do.
  assert.doesNotMatch(await shown(), /Review & publish|History/);
  await app.click('button', 'Page settings');
  await visible('[role=menuitem]', 'Move to…');
  assert.doesNotMatch(await shown(), /Compare with Notion|Share/);
  await picture('page-menu');

  await app.click('[role=menuitem]', 'Move to…');
  await app.click('[role=dialog] li button', '来週の予定');
  await app.click('[role=dialog] button', 'Review move here');
  await says('There is nothing inside it.');
  assert.doesNotMatch(await shown(), /The same people/);
  await app.click('[role=dialog] button', 'Move to 来週の予定');
  await gone('[role=dialog]');
  await app.until(
    `[...document.querySelectorAll('.breadcrumb, nav, header')].length >= 0
      && document.body.innerText.includes('古い資料の本文')`
  );
  await picture('moved');

  await settings('General');
  await visible('input', 'Name of the workspace');
  await picture('settings');
  assert.doesNotMatch(
    await shown(),
    /Users|Groups|Uploads|Downloads|Account|Integrations|Logout|Danger|Notion/
  );
  await app.click('input', 'Name of the workspace');
  await app.press('End', 'End', 35);
  await app.type('2');
  await app.click('button', 'Rename');
  await says('Workspace renamed');

  const file = join(folder, '控え.zip');
  await says('Last exported: never');
  await answer(file);
  await app.click('button', 'Export…');
  await says('The workspace was exported.');
  await gone('p', 'Last exported: never');
  assert.ok(statSync(file).size > 1000);

  // A folder that is there, one that is gone, and the first one again.
  const copies = join(folder, '自動の控え');
  mkdirSync(copies);
  const named = () => readdirSync(copies).filter((name) => /\.zip$/.test(name));
  await answer(copies);
  await app.click('[role=checkbox]');
  await says('Last copied:');
  await says(copies);
  assert.equal(named().length, 1);
  assert.match(named()[0], /^試しの書庫2 /);
  await picture('copies');
  await answer(join(folder, 'gone'));
  await app.click('button', 'Choose folder…');
  await says('The folder could not be found.');
  await picture('copies-failed');
  assert.deepEqual(readdirSync(copies), named());
  await answer(copies);
  await app.click('button', 'Choose folder…');
  await says('Last copied:');
  assert.equal(named().length, 2);

  await spaces();
  await remove('来週の予定');
  await settings('Trash');
  await says('page with 1 more inside');
  await picture('trash');
  await app.click('button', 'Put back 来週の予定');
  await says('The trash is empty.');
  await spaces();
  await open('来週の予定');
  await says('来週の予定の本文');
  await create('捨てるもの');
  await remove('捨てるもの');
  await settings('Trash');
  await app.click('button', 'Delete 捨てるもの for good');
  await app.click('[role=alertdialog] button', 'Delete for good');
  // Until it is gone, it takes the next click.
  await gone('[role=alertdialog]');
  await says('The trash is empty.');

  await settings('Info');
  await says('App information');
  assert.doesNotMatch(await shown(), /Last ping|Domain/);

  // The copy of the day is made when a library is opened again.
  await app.close();
  app = await startApp(folder, { port: 9334 });
  await visible('button', 'Home options');
  await create('あとから書いた');
  await settings('General');
  // Still on, and the folder still open to the app.
  await visible('[role=checkbox][data-state=checked]');
  await app.click('[role=checkbox]');
  await visible('[role=checkbox][data-state=unchecked]');
  await app.click('button[aria-label^="Go back to"]');
  await picture('backup');
  await app.click('[role=alertdialog] button', 'Go back');
  await visible('button', 'Home options');
  await sleep(1000);
  // The first copy is from before anything was written.
  assert.doesNotMatch(await shown(), /あとから書いた|来週の予定/);

  // What was there just before is a copy as well.
  await settings('General');
  await app.until(
    `document.querySelectorAll('button[aria-label^="Go back to"]').length === 2`
  );
  await app.click('li:first-child button[aria-label^="Go back to"]');
  await app.click('[role=alertdialog] button', 'Go back');
  await visible('button', 'Home options');
  await says('あとから書いた');

  // The file takes the place of the library, which had another page since.
  await create('消える予定');
  await app.click('.workspace-sidebar button', '試');
  await app.click('[role=menuitem]', 'All workspaces');
  await answer(file);
  await app.click('button', 'Restore from an exported file…');
  await says('This workspace is on this device already');
  await picture('restore');
  await app.click('[role=alertdialog] button', 'Use the one in the file');
  await visible('button', 'Home options');
  await says('来週の予定');
  await sleep(500);
  assert.doesNotMatch(await shown(), /消える予定/);
  await open('来週の予定');
  await says('来週の予定の本文');
  const libraries = readdirSync(join(folder, 'data', 'libraries'));
  assert.equal(libraries.length, 2, 'The one before is set aside.');
  assert.ok(existsSync(file));
};

let failure;
try {
  await run();
} catch (error) {
  failure = error;
  await picture('library-failure');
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
