import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { inflateRawSync } from 'node:zlib';

import { beforeAll, expect, it, vi } from 'vitest';

import type {
  Block,
  FieldAttributes,
  RichTextContent,
  SortableRecord,
} from '@colanode/core';
import type {
  Site,
  SiteEntry,
} from '@colanode/server/lib/static-site/read-site';
import {
  selectViews,
  type SiteView,
} from '@colanode/server/lib/static-site/select-views';
import {
  writeSite,
  ZipOutputError,
} from '@colanode/server/lib/static-site/write-site';
import { ZipWriter } from '@colanode/server/lib/static-site/zip-writer';

// The pages are written from what was read before, so nothing here asks a
// database or a storage.
vi.mock('@colanode/server/data/database', () => ({
  database: { destroy: async () => {} },
}));
vi.mock('@colanode/server/lib/logger', () => ({
  createLogger: () => ({ warn: () => {} }),
}));
vi.mock('@colanode/server/lib/storage/stored-files', () => ({
  storedFileColumns: [],
}));
vi.mock('@colanode/server/lib/chat-policy', () => ({}));
vi.mock('@colanode/server/lib/groups', () => ({}));
vi.mock('@colanode/server/lib/nodes', () => ({}));
vi.mock('@colanode/server/lib/page-export', () => ({}));
vi.mock('@colanode/server/lib/page-shares', () => ({}));

const attack = `<img src=x onerror="alert(1)"><script>alert(2)</script>'"`;

/** Reads an archive by its directory, as most programs do. */
const unpack = (zip: Buffer) => {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  let at = zip.readUInt32LE(end + 16);
  const files = new Map<string, Buffer>();
  for (let left = zip.readUInt16LE(end + 10); left > 0; left--) {
    const [nameLength, extra] = [
      zip.readUInt16LE(at + 28),
      zip.readUInt16LE(at + 30),
    ];
    const name = zip.toString('utf8', at + 46, at + 46 + nameLength);
    const local = zip.readUInt32LE(at + 42);
    const start =
      local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const content = inflateRawSync(
      zip.subarray(start, start + zip.readUInt32LE(at + 20))
    );
    expect(content.length).toBe(zip.readUInt32LE(at + 24));
    files.set(name, content);
    at += 46 + nameLength + extra;
  }
  return files;
};

const text = (value: string, marks?: Block['content']) => [
  { type: 'text', text: value, ...(marks && { marks: marks as never }) },
];
const body = (
  parentId: string,
  ...blocks: (Partial<Block> & { type: string })[]
): RichTextContent => ({
  type: 'rich_text',
  blocks: Object.fromEntries(
    blocks.map((block, index) => {
      const id = block.id ?? `${parentId}-${index}`;
      return [
        id,
        {
          parentId,
          index: String(index).padStart(3, '0'),
          ...block,
          id,
        } as Block,
      ];
    })
  ),
});

const option = (id: string, name: string, index: string) => ({
  id,
  name,
  index,
  color: 'green',
});
const fields: Record<string, FieldAttributes> = {
  state: {
    id: 'state',
    type: 'select',
    name: `State ${attack}`,
    index: 'a',
    options: {
      open: option('open', 'Open', 'a'),
      shut: option('shut', 'HIDDEN-OPTION', 'b'),
    },
  },
  secret: { id: 'secret', type: 'text', name: 'HIDDEN-FIELD', index: 'b' },
  link: { id: 'link', type: 'url', name: 'Link', index: 'c' },
  related: {
    id: 'related',
    type: 'relation',
    name: 'Related',
    index: 'd',
    databaseId: 'db',
  },
  day: { id: 'day', type: 'date', name: 'Day', index: 'e' },
  by: { id: 'by', type: 'created_by', name: 'By', index: 'f' },
};
const record = (
  id: string,
  name: string,
  state: string,
  extra: SortableRecord['fields'] = {}
): SortableRecord => ({
  id,
  name,
  createdAt: '2026-01-01T00:00:00.000Z',
  createdBy: 'someone',
  fields: {
    state: { type: 'string', value: state },
    secret: { type: 'text', value: `HIDDEN-VALUE-${id}` },
    day: { type: 'string', value: '2027-01-13T00:00:00.000Z' },
    ...extra,
  },
});
const records = [
  record('r1', attack, 'open', {
    link: { type: 'string', value: 'javascript:alert(3)' },
    related: { type: 'string_array', value: ['r2', 'r3'] },
  }),
  record('r2', 'Second row', 'open'),
  record('r3', 'HIDDEN-ROW', 'shut'),
];
const view = (id: string, extra: Partial<SiteView> = {}): SiteView => ({
  id,
  type: 'database_view',
  parentId: 'db',
  name: `View ${id}`,
  layout: 'table',
  index: id,
  filters: {
    f: {
      id: 'f',
      type: 'field',
      fieldId: 'state',
      operator: 'is_in',
      value: ['open'],
    },
  },
  fields: { secret: { id: 'secret', display: false } },
  ...extra,
});

const entry = (
  id: string,
  kind: SiteEntry['kind'],
  name: string,
  parentId: string | null,
  at: number,
  extra: Partial<SiteEntry> = {}
): SiteEntry => ({
  id,
  kind,
  name,
  parentId,
  path: at ? `pages/${at}.html` : 'index.html',
  children: new Set(),
  files: new Set(),
  covers: {},
  followed: true,
  tree: [],
  ...extra,
});

const buildSite = async (everything = false): Promise<Site> => {
  const views = [
    view('a'),
    view('b', {
      layout: 'board',
      groupBy: 'by',
      fields: {},
    }),
    view('c', {
      layout: 'gallery',
      fields: { day: { id: 'day', display: true } },
    }),
    view('d', {
      layout: 'list',
      fields: { link: { id: 'link', display: true } },
    }),
    view('elsewhere', { inline: true, name: 'HIDDEN-VIEW', filters: {} }),
  ];
  const selected = await selectViews({
    fields,
    views,
    records,
    userId: 'me',
    ...(everything && { everything: { name: 'All rows and columns' } }),
  });
  const rows = [...selected.records.keys()].map(
    (id, index): [string, SiteEntry] => [
      id,
      entry(
        id,
        'record',
        records.find((row) => row.id === id)!.name,
        'db',
        index + 3
      ),
    ]
  );
  const file = (id: string, extra = {}) => ({
    id,
    parentId: 'page',
    name: `${id}.bin`,
    mimeType: 'application/octet-stream',
    subtype: 'other',
    size: 200_000,
    path: `files/${id}.bin`,
    stored: { path: id } as never,
    ...extra,
  });
  return {
    rootId: 'page',
    workspaceId: 'workspace',
    entries: new Map([
      [
        'page',
        entry('page', 'page', attack, null, 0, {
          children: new Set(['child', 'db']),
        }),
      ],
      ['child', entry('child', 'page', 'Child page', 'page', 1)],
      ['db', entry('db', 'database', 'Things', 'page', 2)],
      ...rows,
    ]),
    databases: new Map([
      [
        'db',
        {
          fields,
          nameField: 'Name',
          views,
          records: new Map(records.map((row) => [row.id, row])),
          rollupNotes: new Map(),
          recordNodes: new Map(),
          embeddedViewIds: new Set(),
          selected,
          pageCovers: new Set(),
        },
      ],
    ]),
    files: new Map(
      [
        file('good'),
        file('broken'),
        file('gone'),
        file('big', {
          stored: null,
          omitted: true,
          problem: 'Left out of this export',
        }),
      ].map((item) => [item.id, item])
    ),
    people: new Map([
      ['someone', 'Somebody'],
      ['unrelated', 'HIDDEN-PERSON'],
    ]),
    rootRecord: null,
    peopleHidden: false,
    namedPeople: new Set(),
    unreadableDatabases: 0,
    rollupTrees: new Map(),
  };
};

const ICON = '01jhzbza2kpyfc2qerwxx8vm06av';
const LOST_ICON = '01jhzbza2kpyfc2qerwxx8vm07av';
const bodies = new Map([
  [
    'page',
    body(
      'page',
      { type: 'heading1', content: text(attack) },
      {
        type: 'paragraph',
        content: [
          {
            type: 'text',
            text: 'run',
            marks: [{ type: 'link', attrs: { href: 'javascript:alert(4)' } }],
          },
          {
            type: 'text',
            text: 'color',
            marks: [{ type: 'color', attrs: { color: '"><script>' } }],
          },
          {
            type: 'text',
            text: 'to the child',
            marks: [
              {
                type: 'link',
                attrs: { href: 'https://app.example/w/child#block=x' },
              },
            ],
          },
          { type: 'mention', attrs: { target: 'someone' } },
        ],
      },
      {
        type: 'codeBlock',
        content: text('</code></pre><script>alert(5)</script>'),
      },
      { type: 'page', id: 'child' },
      { type: 'database', id: 'db', attrs: { inline: true } },
      { type: 'file', id: 'good' },
      { type: 'file', id: 'broken' },
      { type: 'file', id: 'gone' },
      { type: 'file', id: 'big' },
      { type: 'page', id: 'unreadable' }
    ),
  ],
  ['r1', body('r1', { type: 'paragraph', content: text('Body of a row') })],
]);

const openedIcons: string[] = [];
const write = async (given?: Site) => {
  const site = given ?? (await buildSite());
  const chunks: Uint8Array[] = [];
  const zip = new ZipWriter(async (chunk) => {
    chunks.push(Uint8Array.from(chunk));
  });
  await writeSite(site, zip, {
    loadBodies: async (_, ids) =>
      new Map(ids.map((id) => [id, bodies.get(id) ?? null])),
    openFile: async ({ path: id }) => {
      if (id === 'gone') throw new Error('No such file');
      return {
        stream: Readable.from(
          (function* () {
            yield Buffer.alloc(100_000, 7);
            if (id === 'broken') throw new Error('Connection lost');
            yield Buffer.alloc(100_000, 8);
          })()
        ),
      };
    },
    openIcon: async (id) => {
      openedIcons.push(id);
      if (id !== ICON) throw new Error('No such icon');
      return {
        stream: Readable.from([Buffer.from('icon bytes')]),
        type: 'image/png',
      };
    },
  });
  return Buffer.concat(chunks);
};

let archive: Buffer;
let files: Map<string, Buffer>;
const page = (name: string) => files.get(name)!.toString('utf8');

beforeAll(async () => {
  archive = await write();
  files = unpack(archive);
});

it('keeps what no view shows out of every file', () => {
  for (const [name, content] of files)
    expect(`${name}\n${content.toString('utf8')}`).not.toMatch(/HIDDEN/);
  expect(page('pages/3.html')).toContain('Body of a row');
  expect(page('index.html')).toContain('1 not included');
});

it('includes hidden rows and columns only when asked to', async () => {
  const all = Buffer.concat([
    ...unpack(await write(await buildSite(true))).values(),
  ]);
  for (const name of ['HIDDEN-ROW', 'HIDDEN-FIELD', 'HIDDEN-VALUE-r3'])
    expect(all.includes(name)).toBe(true);
  // A view kept for another page is not a row or a column.
  expect(all.includes('HIDDEN-VIEW')).toBe(false);
});

it('never lets what a person wrote become part of the page', () => {
  for (const [name, content] of files) {
    if (!name.endsWith('.html')) continue;
    const html = content.toString('utf8');
    const tags = html.match(/<[a-z][^>]*>/gi) ?? [];
    // Quotes are escaped in values, so this reads real attributes only.
    for (const item of tags) {
      const bare = item.replace(/"[^"]*"/g, '""');
      expect(bare).not.toMatch(/\son\w+=/i);
      expect(item).not.toMatch(/(?:href|src)="\s*javascript:/i);
    }
    expect(html.match(/<script/g)).toHaveLength(2);
    expect(html).toContain('Content-Security-Policy');
  }
  expect(page('index.html')).toContain('&lt;script&gt;alert(2)&lt;/script&gt;');
});

/** What the sidebar is given, as the script in the export hands it over. */
const readSidebar = (from: Map<string, Buffer>) => {
  const given = vi.fn();
  const script = from.get('assets/sidebar.js')!.toString('utf8');
  const call = script.slice(script.lastIndexOf('\nshowSidebar(') + 1);
  new Function('showSidebar', call)(given);
  return given.mock.calls[0]!;
};

it('gives the sidebar the exported page at the top, and no rows', () => {
  const [root, others] = readSidebar(files);
  expect(root).toEqual({
    path: 'index.html',
    name: attack,
    kind: 'page',
    children: [
      { path: 'pages/1.html', name: 'Child page', kind: 'page' },
      {
        path: 'pages/2.html',
        name: 'Things',
        kind: 'database',
        views: [
          { name: 'View a', layout: 'table' },
          { name: 'View b', layout: 'board' },
          { name: 'View c', layout: 'gallery' },
          { name: 'View d', layout: 'list' },
        ],
      },
    ],
  });
  expect(others).toEqual([]);
  // A row has no line of its own and belongs to its database.
  expect(page('pages/3.html')).toContain('data-current="pages/2.html"');
  expect(page('pages/3.html')).toContain('src="../assets/sidebar.js"');
});

it('keeps the order of the sidebar in the app', async () => {
  const site = await buildSite();
  site.entries.get('page')!.tree = [
    { type: 'space', children: { db: { id: 'db', index: 'Zz' } } } as never,
  ];
  const [root] = readSidebar(unpack(await write(site)));
  expect(root.children.map(({ name }: { name: string }) => name)).toEqual([
    'Things',
    'Child page',
  ]);
});

it('links pages and rows inside the export', () => {
  const index = page('index.html');
  expect(index).toContain('href="pages/1.html#x"');
  expect(index).toContain('href="pages/3.html"');
  expect(index).toContain('Somebody');
  expect(page('contents.html')).toContain('Child page');
  // Every address inside the export leads to a file that is there.
  for (const [name, content] of files) {
    if (!name.endsWith('.html')) continue;
    for (const [, address] of content
      .toString('utf8')
      .matchAll(/(?:href|src)="([^"]*)"/g)) {
      if (/^[a-z]+:/i.test(address!)) continue;
      const target = path.posix.join(
        path.posix.dirname(name),
        decodeURIComponent(address!.split('#')[0]!)
      );
      expect(files.has(target), `${name} → ${target}`).toBe(true);
    }
  }
});

it('goes on without a file it cannot read, and says so', () => {
  expect(files.get('files/good.bin')?.length).toBe(200_000);
  expect(files.has('files/gone.bin')).toBe(false);
  const problems = page('missing-files.html');
  expect(problems).toContain('gone.bin');
  expect(problems).toContain('broken.bin');
  // Somebody chose to leave this one out.
  expect(problems).not.toContain('big.bin');
  const index = page('index.html');
  expect(index).toContain('missing-files.html');
  expect(index).toContain('href="files/good.bin"');
  expect(index).not.toContain('href="files/broken.bin"');
  expect(index).toContain('Left out of this export');
});

it('stops when nobody takes the archive any more', async () => {
  let written = 0;
  const zip = new ZipWriter(async (chunk) => {
    written += chunk.length;
    if (written > 50_000) throw new ZipOutputError('closed');
  });
  const closed = vi.fn();
  await expect(
    writeSite(await buildSite(), zip, {
      loadBodies: async () => new Map(),
      openFile: async () => {
        const stream = Readable.from([Buffer.alloc(100_000), Buffer.alloc(9)]);
        stream.on('close', closed);
        return { stream };
      },
      openIcon: async () => Promise.reject(new Error('No icons here')),
    })
  ).rejects.toThrow('closed');
  await vi.waitFor(() => expect(closed).toHaveBeenCalled());
});

it('ends an unfinished circle of blocks', async () => {
  const site = await buildSite();
  bodies.set(
    'child',
    body(
      'child',
      { type: 'blockquote', id: 'x', parentId: 'child' },
      { type: 'blockquote', id: 'child', parentId: 'x' }
    )
  );
  expect(unpack(await write(site)).has('pages/1.html')).toBe(true);
});

it('is an archive that an ordinary program unpacks', () => {
  const folder = path.join(tmpdir(), `static-site-${process.pid}`);
  mkdirSync(folder, { recursive: true });
  const name = path.join(folder, 'site.zip');
  writeFileSync(name, archive);
  const listed = spawnSync('tar', ['-tf', name.replaceAll('\\', '/')], {
    encoding: 'utf8',
    cwd: folder,
  });
  // GNU tar, which some systems have under this name, knows no ZIP.
  if (listed.status === 0) expect(listed.stdout).toContain('index.html');
});

it('writes an uploaded container icon once and keeps the place of a lost one', async () => {
  const site = await buildSite();
  const before = bodies.get('child');
  const box = (id: string, icon: string) => [
    {
      type: 'blockquote',
      id,
      parentId: 'child',
      attrs: { container: true, icon },
    },
    {
      type: 'paragraph',
      id: id + '-text',
      parentId: id,
      content: text('Text of ' + id),
    },
  ];
  bodies.set(
    'child',
    body(
      'child',
      ...box('one', ICON),
      ...box('two', ICON),
      ...box('lost', LOST_ICON),
      ...box('address', 'https://example.com/x.png')
    )
  );
  openedIcons.length = 0;
  const written = unpack(await write(site));
  if (before) bodies.set('child', before);
  else bodies.delete('child');
  expect(openedIcons).toEqual([ICON, LOST_ICON]);
  const icons = [...written.keys()].filter((name) => name.includes('-icon'));
  expect(icons).toEqual([expect.stringMatching(/-icon\.png$/)]);
  expect(written.get(icons[0]!)!.toString()).toBe('icon bytes');
  const html = written.get('pages/1.html')!.toString('utf8');
  expect(html.split('../' + icons[0]).length - 1).toBe(2);
  expect(html.split('container-icon-image').length - 1).toBe(3);
  expect(html).toContain('Text of lost');
  expect(html).not.toContain('example.com/x.png');
});
