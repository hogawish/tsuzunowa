// Collects the copyright notices and license texts of the packages that ship
// in a build. A package whose license cannot be determined fails the build,
// so a missing notice is found before the image is published.
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

const TEXTS = new URL('./texts/', import.meta.url);

// Packages that name their license only in prose, checked by hand.
const LICENSE_OVERRIDES = {
  // Readme.md: "## License / MIT"
  'combine-errors': 'MIT',
};

const LICENSE_FILE = /^(licen[cs]e|copying|unlicense|copyright)([-_.].*)?$/i;
const NOTICE_FILE = /^notice([-_.].*)?$/i;
const NOT_TEXT = /\.(js|cjs|mjs|ts|json|html|map)$/i;

const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const clean = (text) =>
  text
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .trim();

/** The folder of the installed package that a bundled module belongs to. */
export const packageRoot = (id) => {
  const file = id.replace(/^\0+/, '').split('?')[0].replaceAll('\\', '/');
  const match = /^(.*\/node_modules\/(?:@[^/]+\/)?[^/@][^/]*)(?:\/|$)/.exec(
    file
  );
  return match && existsSync(join(match[1], 'package.json')) ? match[1] : null;
};

const licenseOf = (manifest) => {
  const read = (value) =>
    typeof value === 'string' ? value : (value?.type ?? null);
  const legacy = [manifest.licenses].flat().map(read).filter(Boolean);
  return (
    read(manifest.license) ||
    legacy.join(' OR ') ||
    LICENSE_OVERRIDES[manifest.name] ||
    null
  );
};

const repositoryOf = ({ repository }) => {
  const url = typeof repository === 'string' ? repository : repository?.url;
  return url
    ?.replace(/^git\+|\.git$/g, '')
    .replace(/^(git|ssh|http):\/\/(git@)?/, 'https://')
    .replace(/^github:/, 'https://github.com/');
};

const authorOf = ({ author }) =>
  typeof author === 'string' ? author : author?.name;

const readmeSection = (dir) => {
  const name = readdirSync(dir).find((file) => /^readme(\.|$)/i.test(file));
  if (!name) return null;
  const lines = clean(readFileSync(join(dir, name), 'utf8')).split('\n');
  const start = lines.findIndex((line) =>
    /^#+\s*licen[cs](e|ing)\b/i.test(line)
  );
  if (start < 0) return null;
  const level = /^#+/.exec(lines[start])[0].length;
  const length = lines
    .slice(start + 1)
    .findIndex((line) => (/^#+(?=\s)/.exec(line)?.[0].length ?? 9) <= level);
  return clean(
    lines
      .slice(start + 1, length < 0 ? undefined : start + 1 + length)
      .join('\n')
  );
};

const FULL_TEXT = /permission is hereby granted|redistribution and use/i;

/** What one installed package says about its own license. */
export const readPackage = (dir) => {
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const files = readdirSync(dir)
    .filter(
      (file) => !NOT_TEXT.test(file) && statSync(join(dir, file)).isFile()
    )
    .sort(byName);
  const read = (pattern) =>
    files
      .filter((file) => pattern.test(file))
      .map((file) => clean(readFileSync(join(dir, file), 'utf8')))
      .filter(Boolean);
  const licenses = read(LICENSE_FILE);
  const readme = licenses.length ? null : readmeSection(dir);
  if (readme && FULL_TEXT.test(readme)) licenses.push(readme);
  return {
    name: manifest.name,
    version: manifest.version,
    license: licenseOf(manifest),
    repository: repositoryOf(manifest),
    author: authorOf(manifest),
    text: licenses.join('\n\n') || null,
    notice: read(NOTICE_FILE).join('\n\n') || null,
    readme,
  };
};

const standardText = (license) => {
  const id = license.replace(/-(only|or-later)$/, '');
  const file = new URL(`${encodeURIComponent(id)}.txt`, TEXTS);
  return existsSync(file) ? clean(readFileSync(file, 'utf8')) : null;
};

/** Fills in the text for packages that were published without one. */
const resolveText = (item, all) => {
  if (item.text) return item.text;
  const sibling =
    item.repository &&
    all.find(
      (other) =>
        other.text &&
        other.repository === item.repository &&
        other.license === item.license
    );
  if (sibling) return sibling.text;
  const standard = item.license && standardText(item.license);
  if (!standard) return null;
  return [
    `The package has no license file. It declares: ${item.license}.` +
      (item.author ? `\nAuthor: ${item.author}` : '') +
      (item.repository ? `\nSource: ${item.repository}` : ''),
    item.readme && `From its README:\n\n${item.readme}`,
    standard,
  ]
    .filter(Boolean)
    .join('\n\n');
};

/** Builds the text file for a list of package folders. */
export const buildLicenses = (dirs, product) => {
  const packages = new Map();
  for (const dir of dirs) {
    const item = readPackage(dir);
    if (!item.name || !item.version) continue;
    packages.set(`${item.name}@${item.version}`, item);
  }
  const all = [...packages.keys()].sort(byName).map((key) => packages.get(key));
  if (all.length === 0) throw new Error(`No packages found for ${product}`);

  const missing = [];
  const groups = new Map();
  for (const item of all) {
    const text = item.license && resolveText(item, all);
    if (!text) {
      missing.push(`${item.name}@${item.version} (${item.license ?? 'none'})`);
      continue;
    }
    const body = item.notice ? `${text}\n\nNOTICE\n\n${item.notice}` : text;
    const group = groups.get(body) ?? [];
    group.push(`${item.name} ${item.version} (${item.license})`);
    groups.set(body, group);
  }
  if (missing.length) {
    throw new Error(
      `No license text for: ${missing.join(', ')}.\n` +
        'Check the package, then add its license to LICENSE_OVERRIDES or its ' +
        'standard text to scripts/licenses/texts.'
    );
  }

  const line = '='.repeat(78);
  const sections = [...groups].map(
    ([body, names]) => `${line}\n${names.join('\n')}\n${line}\n\n${body}\n`
  );
  return {
    count: all.length,
    text:
      `Third-party packages in ${product}\n\n` +
      'Generated from the installed packages while building. Fonts, icons and\n' +
      'emoji are listed in THIRD-PARTY-NOTICES.\n\n' +
      sections.join('\n'),
  };
};

/** Every package installed below a node_modules folder. */
export const installedPackages = (modules) => {
  const found = [];
  const visit = (folder) => {
    if (!existsSync(folder)) return;
    for (const entry of readdirSync(folder).sort(byName)) {
      if (entry.startsWith('.')) continue;
      const dir = join(folder, entry);
      if (entry.startsWith('@')) {
        visit(dir);
        continue;
      }
      // Workspace packages are links to this repository's own source.
      if (!realpathSync(dir).split(/[\\/]/).includes('node_modules')) continue;
      if (!statSync(dir).isDirectory()) continue;
      if (existsSync(join(dir, 'package.json'))) found.push(dir);
      visit(join(dir, 'node_modules'));
    }
  };
  visit(modules);
  return found;
};

export const repositoryRoot = dirname(dirname(import.meta.dirname));
