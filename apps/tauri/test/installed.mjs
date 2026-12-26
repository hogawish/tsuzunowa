// Uses the installed app: `node test/installed.mjs write`, and after it was
// installed again `node test/installed.mjs read`. It writes to the libraries
// of whoever runs it, so it only runs on a build machine.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { startApp } from './screen.mjs';

assert.ok(
  process.env.CI && process.env.TSUZUNOWA_PROGRAM,
  'Not a build machine.'
);
const [, , step, pictures] = process.argv;
const app = await startApp(mkdtempSync(join(tmpdir(), 'tsuzunowa-installed-')));
const visible = (selector, text) =>
  app.until(`!!(${app.find(selector, text)})`, 30);

try {
  if (step === 'write') {
    await app.click('input', 'Name of the new library');
    await app.type('試しの書庫');
    await app.click('button', 'Create');
    await visible('button', 'Home options');
    await app.click('button', 'Home options');
    await app.click('[role=menuitem]', 'Add page');
    await app.click('[role=dialog] input');
    await app.type('来週の予定');
    await app.click('[role=dialog] button[type=submit]');
    await visible('.ProseMirror');
    await app.click('.ProseMirror');
    await app.type('入れ直しても残る本文');
    await sleep(1000);
    // What tests use to answer dialogs must not be in a release build.
    const refused = await app.evaluate(
      `window.__TAURI__.core.invoke('test_choose', { path: 'C:/x' }).then(() => null, String)`
    );
    assert.match(refused ?? 'It was allowed.', /not found/);
  } else await visible('.ProseMirror p', '入れ直しても残る本文');
  assert.deepEqual(app.problems, []);
  console.log(step, 'passed');
} finally {
  if (pictures) await app.picture(join(pictures, `${step}.png`));
  await app.close();
}
process.exit(0);
