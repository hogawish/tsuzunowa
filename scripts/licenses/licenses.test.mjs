import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';

import {
  buildLicenses,
  installedPackages,
  packageRoot,
  repositoryRoot,
} from './collect.mjs';

const temp = mkdtempSync(join(tmpdir(), 'licenses-'));
after(() => rmSync(temp, { recursive: true, force: true }));

const add = (name, manifest, files = {}) => {
  const dir = join(temp, 'node_modules', name);
  mkdirSync(dir, { recursive: true });
  const content = { name, version: '1.0.0', ...manifest };
  writeFileSync(join(dir, 'package.json'), JSON.stringify(content));
  for (const [file, text] of Object.entries(files)) {
    writeFileSync(join(dir, file), text);
  }
  return dir;
};
const list = (...dirs) => buildLicenses(dirs, 'a test').text;

test('keeps the license and the NOTICE of a package', () => {
  const text = list(
    add(
      'full',
      { license: 'Apache-2.0' },
      { LICENSE: 'Terms', NOTICE: 'Made by A' }
    )
  );
  assert.match(text, /full 1\.0\.0 \(Apache-2\.0\)/);
  assert.match(text, /Terms\n\nNOTICE\n\nMade by A/);
});

test('finds license texts under their other usual names', () => {
  for (const file of [
    'LICENSE-MIT.txt',
    'licence.md',
    'COPYING',
    'LICENSE.BSD',
  ]) {
    const name = 'named-' + file.toLowerCase().replaceAll('.', '-');
    assert.match(
      list(add(name, { license: 'MIT' }, { [file]: 'Terms' })),
      /Terms/
    );
  }
});

test('uses the README, then the same repository, then the standard text', () => {
  const readme =
    '# A\n## License\nMIT\nPermission is hereby granted to X\n## Next\nno';
  const fromReadme = list(
    add('readme', { license: 'MIT' }, { 'README.md': readme })
  );
  assert.match(fromReadme, /granted to X/);
  assert.doesNotMatch(fromReadme, /Next/);

  const repository = { url: 'git+https://example.invalid/mono.git' };
  const one = add(
    'mono-a',
    { license: 'MIT', repository },
    { LICENSE: 'Mono terms' }
  );
  const two = add('mono-b', { license: 'MIT', repository: repository.url });
  assert.match(
    list(one, two),
    /mono-a 1\.0\.0 \(MIT\)\nmono-b 1\.0\.0 \(MIT\)/
  );

  const bare = list(add('bare', { license: 'ISC', author: 'Someone' }));
  assert.match(bare, /no license file\. It declares: ISC\.\nAuthor: Someone/);
  assert.match(bare, /Permission to use, copy, modify/);
});

test('stops when a package has no license or no text for it', () => {
  assert.throws(() => list(add('unknown', {})), /unknown@1\.0\.0 \(none\)/);
  const odd = add('odd', { license: 'Odd-1.0' });
  assert.throws(() => list(odd), /odd@1\.0\.0 \(Odd-1\.0\)/);
  assert.throws(() => list(), /No packages found/);
});

test('maps bundled modules to packages and finds nested ones', () => {
  const dir = add('@scope/pkg', { license: 'MIT' }, { LICENSE: 'x' });
  const nested = add('@scope/pkg/node_modules/inner', {}, {});
  const slashes = (value) => value.replaceAll('\\', '/');
  assert.equal(packageRoot(`\0${dir}/dist/a.js?commonjs`), slashes(dir));
  assert.equal(packageRoot(`${nested}/index.js`), slashes(nested));
  assert.equal(packageRoot(join(repositoryRoot, 'packages/ui/src/a.ts')), null);
  const found = installedPackages(join(temp, 'node_modules'));
  assert.ok(found.includes(dir) && found.includes(nested));
});

// Assets are copied into this repository, so no build step can list them.
const read = (file) => readFileSync(join(repositoryRoot, file), 'utf8');
const notices = read('THIRD-PARTY-NOTICES');

test('names the exact version of every bundled icon and emoji set', () => {
  const tag = (file, name) =>
    new RegExp(`const ${name}_TAG = '([^']+)'`).exec(read(file))[1];
  const emojis = 'scripts/src/emojis/index.ts';
  const icons = 'scripts/src/icons/index.ts';
  for (const title of [
    `Twemoji ${tag(emojis, 'TWEEMOJI')} (`,
    `Emoji Mart ${tag(emojis, 'EMOJI_MART')} (`,
    `Remix Icon ${tag(icons, 'REMIX_ICON')} (`,
  ]) {
    assert.ok(notices.includes(`\n${title}`), `${title} is not in the notices`);
  }
});

test('names the exact version of every bundled font and of Lucide', () => {
  const lock = JSON.parse(read('package-lock.json')).packages;
  const fonts = Object.keys(lock).filter((key) =>
    key.startsWith('node_modules/@fontsource')
  );
  assert.ok(fonts.length > 0);
  for (const key of fonts) {
    const version = `(Fontsource Variable ${lock[key].version})`;
    const name = key.split('/').pop().replaceAll('-', ' ');
    assert.ok(
      notices.toLowerCase().includes(`\n${name} ${version}`.toLowerCase()),
      `${name} ${version} is not in the notices`
    );
  }
  const lucide = lock['node_modules/lucide-react'].version;
  assert.ok(notices.includes(`\nLucide ${lucide} (`));
});

test('leaves out the icons of brands', () => {
  const removed = read('packages/ui/src/lib/removed-icons.ts').match(
    /(?<=')01\w+(?=')/g
  );
  // Three runs of the icon generator, and 185 icons by their id.
  assert.equal(removed.length, 188);
  const names = read('scripts/src/icons/index.ts')
    .match(/const UNBUNDLED_ICONS = \[([^\]]+)\]/)[1]
    .match(/(?<=')[\w-]+(?=')/g);
  const sprite = [
    ...read('assets/icons/icons.svg').matchAll(/<symbol [^>]*id="([^"]+)"/g),
  ].map((match) => match[1]);
  for (const file of ['icons.db', 'icons.min.db']) {
    const path = join(repositoryRoot, 'assets/icons', file);
    const db = new DatabaseSync(path, { readOnly: true });
    const icons = db.prepare('SELECT id, code, category_id FROM icons').all();
    db.close();
    assert.deepEqual(icons.map((icon) => icon.id).sort(), sprite.sort());
    for (const { id, code, category_id } of icons) {
      assert.ok(code.startsWith('ri-') && category_id !== 'logos', code);
      assert.ok(!names.includes(code.slice(3)), code);
      assert.ok(!removed.some((prefix) => id.startsWith(prefix)), code);
    }
  }
});
