import { inflateRawSync } from 'node:zlib';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { FieldAttributes, SiteList, SortableRecord } from '@colanode/core';
import { canStillRead } from '@colanode/server/lib/static-site/access';
import type {
  Site,
  SiteEntry,
} from '@colanode/server/lib/static-site/read-site';
import {
  selectViews,
  type SiteView,
} from '@colanode/server/lib/static-site/select-views';
import {
  createTurns,
  sortInTurns,
} from '@colanode/server/lib/static-site/turns';
import { writeSite } from '@colanode/server/lib/static-site/write-site';
import { ZipWriter } from '@colanode/server/lib/static-site/zip-writer';

vi.mock('@colanode/server/data/database', () => {
  let ids: string[] = [];
  const query: Record<string, unknown> = {
    execute: async () => ids.map((id) => ({ id, parent_id: null })),
    where: (column: string, _: string, value: string[]) => {
      if (column === 'id') ids = value;
      return query;
    },
  };
  for (const step of ['selectFrom', 'selectAll']) query[step] = () => query;
  return { database: { ...query, destroy: async () => {} } };
});
vi.mock('@colanode/server/lib/logger', () => ({
  createLogger: () => ({ warn: () => {} }),
}));
vi.mock('@colanode/server/lib/storage/stored-files', () => ({
  storedFileColumns: [],
}));
vi.mock('@colanode/server/lib/nodes', () => ({
  mapNode: ({ id }: { id: string }) => ({ id, type: 'record' }),
}));
vi.mock('@colanode/server/lib/chat-policy', () => ({}));
vi.mock('@colanode/server/lib/groups', () => ({}));
vi.mock('@colanode/server/lib/page-export', () => ({}));
vi.mock('@colanode/server/lib/page-shares', () => ({}));

const ROWS = 6000;
/** Far below the number of rows, so that no step can go through all at once. */
const AT_ONCE = 2000;

// Every look at the clock is ten milliseconds later, which ends a turn. What is counted is the work
// between two turns, which does not depend on how fast this computer is.
beforeEach(() => {
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => (now += 10));
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** The most that `touch` was called before others had a turn. */
const watch = async (work: (touch: () => void) => Promise<unknown>) => {
  let [count, most, isDone] = [0, 0, false];
  const tick = () => {
    count = 0;
    if (!isDone) setImmediate(tick);
  };
  tick();
  await work(() => {
    most = Math.max(most, ++count);
  }).finally(() => {
    isDone = true;
  });
  return most;
};

const fields: Record<string, FieldAttributes> = {
  note: { id: 'note', type: 'text', name: 'Note', index: 'a' },
  state: {
    id: 'state',
    type: 'select',
    name: 'State',
    index: 'b',
    options: {
      todo: { id: 'todo', name: 'To do', color: 'gray', index: 'a' },
      done: { id: 'done', name: 'Done', color: 'green', index: 'b' },
    },
  },
};
const shown = { fields: { note: { id: 'note', display: true } } };
const views = (
  [
    { layout: 'table' },
    {
      layout: 'list',
      ...shown,
      sorts: { s: { id: 's', fieldId: 'note', direction: 'desc' } },
    },
    { layout: 'gallery', ...shown },
    { layout: 'board', ...shown, groupBy: 'state' },
  ] satisfies Partial<SiteView>[]
).map(
  (view, index): SiteView => ({
    type: 'database_view',
    parentId: 'db',
    id: `v${index}`,
    index: `a${index}`,
    name: view.layout,
    ...view,
  })
);

const buildRecords = (touch: () => void): SortableRecord[] =>
  Array.from({ length: ROWS }, (_, index) => {
    const values: SortableRecord['fields'] = {
      note: { type: 'text', value: `Note ${(index * 7919) % ROWS}` },
      state: { type: 'string', value: index % 2 ? 'todo' : 'done' },
    };
    return {
      id: `r${index}`,
      name: `Row ${index}`,
      createdAt: '2026-12-01T00:00:00.000Z',
      createdBy: 'me',
      get fields() {
        touch();
        return values;
      },
    };
  });

it('lets others go first while the rows of a view are chosen and sorted', async () => {
  const most = await watch((touch) =>
    selectViews({
      fields,
      views,
      records: buildRecords(touch),
      userId: 'me',
    })
  );
  expect(most).toBeGreaterThan(0);
  // Each comparison looks at two rows, and a run is sorted in one go.
  expect(most).toBeLessThan(10 * AT_ONCE);
});

it('lets others go first while a long table is written', async () => {
  let touch = () => {};
  const records = buildRecords(() => touch());
  const selected = await selectViews({ fields, views, records, userId: 'me' });
  const entry = (id: string, kind: SiteEntry['kind'], path: string) => ({
    id,
    kind,
    name: id,
    path,
    parentId: kind === 'record' ? 'db' : null,
    children: new Set<string>(),
    files: new Set<string>(),
    covers: {},
    followed: true,
    tree: [],
  });
  const entries: SiteEntry[] = [
    entry('db', 'database', 'index.html'),
    ...records.map(({ id }) => entry(id, 'record', `pages/${id}.html`)),
  ];
  const site = {
    rootId: 'db',
    workspaceId: 'w',
    entries: new Map(entries.map((item) => [item.id, item])),
    databases: new Map([
      [
        'db',
        {
          fields,
          nameField: 'Name',
          views,
          records: new Map(records.map((record) => [record.id, record])),
          rollupNotes: new Map(),
          selected,
        },
      ],
    ]),
    files: new Map(),
    people: new Map(),
    namedPeople: new Set(),
    rootRecord: null,
  } as unknown as Site;

  const write = async (previous: SiteList | null) => {
    let written = 0;
    let largest = 0;
    const zip = new ZipWriter(async (chunk) => {
      // It always has room, which is when nothing else makes the export wait.
      written += chunk.length;
      largest = Math.max(largest, chunk.length);
    });
    const most = await watch((count) => {
      touch = count;
      return writeSite(site, zip, {
        loadBodies: async () => new Map(),
        openIcon: async () => Promise.reject(new Error('No icons here')),
        previous,
      });
    });
    expect(written).toBeGreaterThan(ROWS * 100);
    expect(most).toBeGreaterThan(0);
    expect(most).toBeLessThan(AT_ONCE);
    // The page with the table never exists as a whole.
    expect(largest).toBeLessThan(200_000);
    return written;
  };
  const whole = await write(null);
  // Everything differs from an empty export. It is compared, and then written.
  const update = await write({ format: 1, site: '', files: {}, check: '' });
  expect(update).toBeGreaterThan(whole);
  // It writes thousands of files twice, which takes its time on a
  // busy computer.
}, 60_000);

it('lets others go first while access is looked up again', async () => {
  const ids = Array.from({ length: ROWS }, (_, index) => `r${index}`);
  const most = await watch(async (touch) => {
    const reader = {
      canRead: async () => {
        touch();
        return true;
      },
      canTakeFile: async () => true,
      seesPeople: true,
    };
    const contents = { ids, fileIds: [], parents: {} };
    expect(await canStillRead(reader, 'w', contents)).toBe(true);
  });
  expect(most).toBeGreaterThan(0);
  expect(most).toBeLessThan(AT_ONCE);
});

it('packs a long text bit by bit, also when it comes as one', async () => {
  // Hardly gets shorter, and has letters of three bytes at every cut.
  const text = Array.from({ length: 300_000 }, (_, index) =>
    String.fromCharCode(0x4e00 + ((index * 7919) % 20_011))
  ).join('');
  const chunks: Uint8Array[] = [];
  const zip = new ZipWriter(async (chunk) => {
    chunks.push(Uint8Array.from(chunk));
  });
  await zip.addText('a.txt', text);
  expect(Math.max(...chunks.map(({ length }) => length))).toBeLessThan(200_000);
  const packed = Buffer.concat(chunks).subarray(30 + 'a.txt'.length);
  expect(inflateRawSync(packed).toString('utf8')).toBe(text);
});

it('sorts in turns as it would at once', async () => {
  for (const length of [0, 1, 500, 501, 3777]) {
    const items = Array.from({ length }, (_, index) => ({
      index,
      key: (index * 31) % 97,
    }));
    const compare = (a: { key: number }, b: { key: number }) => a.key - b.key;
    expect(await sortInTurns(items, compare, createTurns())).toEqual(
      [...items].sort(compare)
    );
  }
});
