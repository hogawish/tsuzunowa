// Writes the licenses of the Rust parts of the app next to those of the page:
// `node crate-licenses.mjs`, after `vite build` and before the installer.
// A part whose license text cannot be found stops the build.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const FILE = /^(licen[cs]e|copying|unlicense|copyright|notice)([-_.].*)?$/i;
const own = ['tsuzunowa', 'tsuzunowa-onenote-import'];
const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const clean = (text) => text.replace(/\r\n?/g, '\n').trim();

const readPackages = (folder) =>
  JSON.parse(
    execFileSync(
      'cargo',
      [
        'metadata',
        '--locked',
        '--format-version=1',
        '--filter-platform=x86_64-pc-windows-msvc',
        `--manifest-path=${join(import.meta.dirname, folder, 'Cargo.toml')}`,
      ],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
    )
  ).packages;

const packages = new Map(
  [
    ...readPackages('src-tauri'),
    ...readPackages('../../scripts/onenote-import'),
  ].map((part) => [part.id, part])
);
const crates = [...packages.values()]
  .filter(({ name }) => !own.includes(name))
  .map((crate) => {
    const folder = dirname(crate.manifest_path);
    const files = readdirSync(folder, { withFileTypes: true })
      .filter((entry) => entry.isFile() && FILE.test(entry.name))
      .map(({ name }) => name)
      .sort(byName);
    const texts = files.map((file) =>
      clean(readFileSync(join(folder, file), 'utf8'))
    );
    return { ...crate, text: texts.filter(Boolean).join('\n\n') };
  })
  .sort((a, b) => byName(a.name, b.name) || byName(a.version, b.version));

/** The text of a part that was published without one. */
const standardText = (crate) => {
  const { license } = crate;
  const from =
    license === 'MIT'
      ? new URL('../../scripts/licenses/texts/MIT.txt', import.meta.url)
      : null;
  const text = from
    ? clean(readFileSync(from, 'utf8'))
    : crates.find(
        (other) =>
          other.text &&
          other.license === license &&
          // Other licenses name their holder, so only the same source will do.
          (license === 'MPL-2.0' || other.repository === crate.repository)
      )?.text;
  if (!text)
    throw new Error(`No license text for ${crate.name} (${license ?? 'none'})`);
  return [
    `The part has no license file. It declares: ${license}.`,
    crate.authors.length && `Authors: ${crate.authors.join(', ')}`,
    `Source: ${crate.repository}\n`,
    text,
  ]
    .filter(Boolean)
    .join('\n');
};

const groups = new Map();
for (const crate of crates) {
  const text = crate.text || standardText(crate);
  const name = `${crate.name} ${crate.version} (${crate.license}) ${crate.repository ?? ''}\nSource: https://crates.io/crates/${crate.name}/${crate.version}/download`;
  groups.set(text, [...(groups.get(text) ?? []), name.trim()]);
}
const line = '='.repeat(78);
const sections = [...groups].map(
  ([text, names]) => `${line}\n${names.join('\n')}\n${line}\n\n${text}\n`
);
writeFileSync(
  join(import.meta.dirname, 'dist/rust-licenses.txt'),
  `Rust parts of the Tsuzunowa desktop app\n\n${sections.join('\n')}`
);
console.log(`Wrote the licenses of ${crates.length} Rust parts`);
