import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import Zip from 'adm-zip';

import { withArchive } from './archive';
import { attributes, withCheckpoint, type PlannedNode } from './checkpoint';
import {
  createValueWriter,
  notionValues,
  readNotionValues,
  valuesFileSchema,
  type NotionValuesFile,
} from './notion-values';
import { buildPlan } from './plan';

const id = (n: number) => String(n).padStart(32, '0');
const dashed = (n: number) =>
  id(n).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
const [TASKS, CLIENTS] = [1, 2];
const read = (files: NotionValuesFile[]) =>
  notionValues(files.map((file) => valuesFileSchema.parse(file)));
const title = { id: 'title', name: 'Name', type: 'title' };
const link = {
  id: 'rel',
  name: 'Client',
  type: 'relation',
  settings: { database_id: dashed(CLIENTS) },
};
const formula = { id: 'for', name: 'Label', type: 'formula', settings: {} };
const names = {
  id: 'rol',
  name: 'Names',
  type: 'rollup',
  settings: { relation_property_id: 'rel', rollup_property_id: 'title' },
};
const relation = (...ids: number[]) => ({
  type: 'relation' as const,
  ids: ids.map(id),
  complete: true,
});
const says = (string: string) => ({
  type: 'formula' as const,
  formula: { type: 'string', string },
  complete: true,
});
const shows = (...texts: string[]) => ({
  type: 'rollup' as const,
  rollup: {
    type: 'array',
    function: 'show_original',
    array: texts.map((text) => ({ type: 'title', text })),
  },
  complete: true,
});
const file = (
  database: number,
  columns: NotionValuesFile['tables'][number]['columns'],
  rows: NotionValuesFile['tables'][number]['rows'],
  readAt = '2026-01-02T00:00:00.000Z'
): NotionValuesFile => ({
  format: 1,
  id: id(database),
  readAt,
  status: 200,
  tables: [{ id: id(database), columns, rows }],
});

const page = (name: string) =>
  `<html><body><article><header><h1 class="page-title">${name}</h1></header><div class="page-body"><p>${name}</p></div></article></body></html>`;

async function plan(
  values: NotionValuesFile[],
  check: (
    summary: Awaited<ReturnType<typeof buildPlan>>,
    node: (path: string) => ReturnType<typeof attributes>,
    everything: string,
    ids: (path: string) => string
  ) => void
) {
  const temporary = await mkdtemp(join(tmpdir(), 'tsuzunowa-notion-values-'));
  try {
    const zip = new Zip();
    const files: Record<string, string> = {
      [`Tasks ${id(TASKS)}.csv`]:
        'Name,Memo\nOne,first\nTwo,second\nThree,third',
      [`Tasks/One ${id(11)}.html`]: page('One'),
      [`Tasks/Two ${id(12)}.html`]: page('Two'),
      [`Tasks/Three ${id(13)}.html`]: page('Three'),
      [`Clients ${id(CLIENTS)}.csv`]: 'Name\nAcme\nBirch',
      [`Clients/Acme ${id(21)}.html`]: page('Acme'),
      [`Clients/Birch ${id(22)}.html`]: page('Birch'),
    };
    for (const [path, text] of Object.entries(files))
      zip.addFile(path, Buffer.from(text));
    const path = join(temporary, 'export.zip');
    zip.writeZip(path);
    await withCheckpoint(temporary, (db) =>
      withArchive(
        path,
        temporary,
        { maxEntries: 100, maxExpandedBytes: 1024 ** 2 },
        async (archive) => {
          const summary = await buildPlan(
            db,
            archive,
            'Migration',
            undefined,
            undefined,
            false,
            undefined,
            undefined,
            'UTC',
            read(values)
          );
          const rows = db.prepare('SELECT * FROM nodes').all() as PlannedNode[];
          const at = (path: string) => rows.find((row) => row.path === path)!;
          check(
            summary,
            (path) => attributes(at(path)),
            JSON.stringify(rows),
            (path) => at(path).id
          );
        }
      )
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
const field = (node: unknown, name: string) =>
  Object.values(
    (
      node as {
        fields: Record<
          string,
          { id: string; name: string; type: string; databaseId?: string }
        >;
      }
    ).fields
  ).find((candidate) => candidate.name === name);
const cell = (node: unknown, fieldId: string) =>
  (node as { fields: Record<string, { value: unknown }> }).fields[fieldId]
    ?.value;

test('the columns an export left out are made from what Notion gave', async () => {
  await plan(
    [
      file(
        TASKS,
        [
          title,
          { id: 'memo', name: 'Memo', type: 'rich_text' },
          link,
          formula,
          names,
        ],
        [
          {
            id: id(11),
            title: 'One',
            values: {
              rel: relation(21, 22),
              for: says('First of two'),
              rol: shows('Acme', 'Birch'),
            },
          },
          {
            id: id(12),
            title: 'Two',
            values: { rel: relation(), for: says(''), rol: shows() },
          },
        ]
      ),
    ],
    (summary, node, _, ids) => {
      const table = node(`Tasks ${id(TASKS)}.csv`);
      const client = field(table, 'Client')!;
      assert.equal(client.type, 'relation');
      assert.equal(client.databaseId, ids(`Clients ${id(CLIENTS)}.csv`));
      const one = node(`Tasks/One ${id(11)}.html`);
      assert.deepEqual(cell(one, client.id), [
        ids(`Clients/Acme ${id(21)}.html`),
        ids(`Clients/Birch ${id(22)}.html`),
      ]);
      assert.equal(cell(one, field(table, 'Memo')!.id), 'first');
      assert.equal(cell(one, field(table, 'Label')!.id), 'First of two');
      assert.equal(cell(one, field(table, 'Names')!.id), 'Acme, Birch');
      assert.equal(
        cell(node(`Tasks/Two ${id(12)}.html`), client.id),
        undefined
      );
      assert.deepEqual(summary.addedFromNotion, {
        readFrom: '2026-01-02T00:00:00.000Z',
        readTo: '2026-01-02T00:00:00.000Z',
        databases: 1,
        columns: 3,
        values: 3,
        rowsNotRead: 1,
        incomplete: 0,
        withheld: 0,
      });
      assert.equal(summary.columnsNotExported, undefined);
    }
  );
});

test('a relation with no row in it still points at its database', async () => {
  await plan(
    [
      file(
        TASKS,
        [title, link],
        [{ id: id(11), title: 'One', values: { rel: relation() } }]
      ),
    ],
    (_, node, __, ids) => {
      assert.equal(
        field(node(`Tasks ${id(TASKS)}.csv`), 'Client')!.databaseId,
        ids(`Clients ${id(CLIENTS)}.csv`)
      );
    }
  );
});

test('one of several tables is found by its own ID', async () => {
  const settings = {
    database_id: dashed(77),
    data_source_id: dashed(CLIENTS),
  };
  await plan(
    [
      file(
        TASKS,
        [title, { ...link, settings }],
        [{ id: id(11), title: 'One', values: { rel: relation() } }]
      ),
    ],
    (_, node, __, ids) => {
      assert.equal(
        field(node(`Tasks ${id(TASKS)}.csv`), 'Client')!.databaseId,
        ids(`Clients ${id(CLIENTS)}.csv`)
      );
    }
  );
});

test('a table that was read again replaces the refusal before it', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'tsuzunowa-notion-values-'));
  try {
    const save = async (folder: string, content: NotionValuesFile) => {
      await mkdir(join(temporary, folder), { recursive: true });
      await writeFile(
        join(temporary, folder, content.id + '.json'),
        JSON.stringify(content)
      );
    };
    await save('first', { ...file(TASKS, [], []), status: 404, tables: [] });
    await save('first', file(CLIENTS, [title], []));
    await save('second', file(TASKS, [title, formula], []));
    const values = await readNotionValues(
      ['first', 'second'].map((folder) => join(temporary, folder))
    );
    assert.deepEqual(
      [...values].map(([key, { columns }]) => [key, columns.length]).sort(),
      [
        [id(TASKS), 2],
        [id(CLIENTS), 1],
      ]
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test('nothing of a row the import does not hold is written, only reported', async () => {
  await plan(
    [
      file(
        TASKS,
        [title, link, formula, names],
        [
          {
            id: id(11),
            title: 'One',
            values: {
              rel: relation(21, 99),
              for: says('Acme and Secretive'),
              rol: shows('Acme', 'Secretive'),
            },
          },
        ]
      ),
    ],
    (summary, node, everything, ids) => {
      const table = node(`Tasks ${id(TASKS)}.csv`);
      const one = node(`Tasks/One ${id(11)}.html`);
      assert.deepEqual(cell(one, field(table, 'Client')!.id), [
        ids(`Clients/Acme ${id(21)}.html`),
      ]);
      assert(!everything.includes('Secretive'));
      assert(!everything.includes(id(99)));
      assert.equal(summary.addedFromNotion?.withheld, 2);
      assert.deepEqual(
        summary.relationsWithheld.map(({ name, target, reason }) => [
          name,
          target,
          reason,
        ]),
        [
          ['Label', 'Acme and Secretive', 'not-checked'],
          ['Names', 'Acme, Secretive', 'not-checked'],
          ['Client', id(99), 'not-found'],
        ]
      );
    }
  );
});

test('a column the export has keeps what the export says', async () => {
  await plan(
    [
      file(
        TASKS,
        [title, { ...formula, name: 'Memo' }],
        [{ id: id(11), title: 'One', values: { for: says('newer') } }]
      ),
    ],
    (summary, node) => {
      const table = node(`Tasks ${id(TASKS)}.csv`);
      assert.equal(
        cell(node(`Tasks/One ${id(11)}.html`), field(table, 'Memo')!.id),
        'first'
      );
      assert.equal(summary.addedFromNotion?.columns, 0);
    }
  );
});

const written = (
  value: NotionValuesFile['tables'][number]['rows'][number]['values'][string]
) =>
  createValueWriter(
    read([]),
    new Map([[id(21), { name: 'Acme' }]]),
    'Asia/Tokyo'
  )
    .missing(
      {
        id: id(TASKS),
        readAt: '',
        columns: [{ ...formula, type: value.type }],
        rows: [{ id: id(11), title: '', values: { for: value } as never }],
      },
      [],
      () => assert.fail('withheld')
    )[0]!
    .cells.get(id(11));

test('results are written as an export shows them', () => {
  const result = (value: Record<string, unknown> & { type: string }) =>
    written({ type: 'formula', formula: value, complete: true });
  assert.equal(result({ type: 'number', number: 0.25 }), '0.25');
  assert.equal(result({ type: 'number', number: null }), '');
  assert.equal(result({ type: 'boolean', boolean: false }), 'No');
  assert.equal(
    result({ type: 'date', date: { start: '2026-01-02', end: '2026-01-05' } }),
    '2026-01-02 → 2026-01-05'
  );
  assert.equal(
    result({
      type: 'date',
      date: { start: '2026-01-02T20:00:00.000+00:00', end: null },
    }),
    '2026-01-03 05:00'
  );
  const rollup = (value: Record<string, unknown> & { type: string }) =>
    written({ type: 'rollup', rollup: value as never, complete: true });
  assert.equal(
    rollup({ type: 'number', function: 'percent_checked', number: 1 / 3 }),
    '33.3333%'
  );
  assert.equal(rollup({ type: 'number', function: 'sum', number: 12 }), '12');
  assert.equal(
    rollup({
      type: 'array',
      function: 'show_original',
      array: [
        { type: 'people', people: [{ name: 'Sample' }] },
        { type: 'status', name: 'Done' },
        { type: 'select', name: null },
        { type: 'relation', ids: [id(21)] },
        { type: 'unique_id', prefix: 'T', number: 4 },
      ],
    }),
    'Sample, Done, Acme, T-4'
  );
});

test('a result read through another row is held to what that row reads', () => {
  const reads = {
    ...names,
    settings: { relation_property_id: 'rel', rollup_property_id: 'for' },
  };
  const outer = file(
    TASKS,
    [title, link, reads],
    [
      {
        id: id(11),
        title: 'One',
        values: {
          rel: relation(21),
          rol: {
            type: 'rollup',
            rollup: {
              type: 'array',
              array: [
                {
                  type: 'formula',
                  formula: { type: 'string', string: 'Hidden' },
                },
              ],
            },
            complete: true,
          },
        },
      },
    ]
  );
  const inner = (target: number) =>
    file(
      CLIENTS,
      [title, link, formula],
      [
        {
          id: id(21),
          title: 'Acme',
          values: { rel: relation(target), for: says('Hidden') },
        },
      ]
    );
  const held = new Map([11, 21, 22].map((n) => [id(n), { name: 'Row' }]));
  for (const [target, expected] of [
    [22, 0],
    [99, 1],
  ] as const) {
    const values = read([outer, inner(target)]);
    let withheld = 0;
    createValueWriter(values, held).missing(
      values.get(id(TASKS))!,
      [],
      () => withheld++
    );
    assert.equal(withheld, expected);
  }
});

test('a formula is held back only for the relations it reads', () => {
  const other = { ...formula, id: 'oth', name: 'Other' };
  const withheld = (...expressions: (string | undefined)[]) => {
    const [label, second] = expressions.map((expression) => ({
      ...(expression !== undefined && { expression }),
    }));
    const values = read([
      file(
        TASKS,
        [
          title,
          link,
          { ...formula, settings: label! },
          { ...other, settings: second ?? { expression: '"fixed"' } },
        ],
        [
          {
            id: id(11),
            title: 'One',
            values: {
              rel: relation(99),
              for: says('Words'),
              oth: says('Words'),
            },
          },
        ]
      ),
    ]);
    const names: string[] = [];
    createValueWriter(values, new Map([[id(11), { name: 'One' }]])).missing(
      values.get(id(TASKS))!,
      [],
      ({ column }) => names.push(column)
    );
    return names;
  };
  assert.deepEqual(withheld('prop("Memo")'), []);
  assert.deepEqual(withheld('prop("Client").first().prop("Name")'), ['Label']);
  assert.deepEqual(withheld('{{notion:block_property:rel:0:0}}'), ['Label']);
  assert.deepEqual(withheld('prop("Other")', 'prop("Client")'), [
    'Label',
    'Other',
  ]);
  // Nothing says what it reads.
  assert.deepEqual(withheld(undefined), ['Label']);
});

test('a formula goes on calculating where it gives what Notion gave', async () => {
  const number = { id: 'num', name: 'Hours', type: 'formula' };
  const gives = (number: number, complete = true) => ({
    type: 'formula' as const,
    formula: { type: 'number', number },
    complete,
  });
  const columns = (expression: string) => [
    title,
    { ...number, settings: { expression } },
    { id: 'memo', name: 'Memo', type: 'rich_text' },
  ];
  const rows = (last: ReturnType<typeof gives>) => [
    { id: id(11), title: 'One', values: { num: gives(5) } },
    { id: id(12), title: 'Two', values: { num: gives(6) } },
    { id: id(13), title: 'Three', values: { num: last } },
  ];
  const length = 'length(prop("Memo"))';
  const tasks = `Tasks ${id(TASKS)}.csv`;
  await plan(
    [file(TASKS, columns(length), rows(gives(5)))],
    (summary, node) => {
      assert.deepEqual(
        summary.calculations?.map(({ name, problems }) => [name, problems]),
        [['Hours', undefined]]
      );
      const made = field(node(tasks), 'Hours') as { type: string };
      assert.equal(made.type, 'rollup');
    }
  );
  // One row that differs is enough to leave the column as text.
  await plan(
    [file(TASKS, columns(length), rows(gives(4)))],
    (summary, node) => {
      assert.equal(
        summary.calculations?.[0]?.problems?.[0]?.reason,
        'different'
      );
      assert.equal(field(node(tasks), 'Hours')?.type, 'text');
    }
  );
  // So is one whose result is not known, though the others agree. What the
  // import does know of the results stays.
  const all = rows(gives(5));
  for (const [reason, held, last] of [
    ['incomplete', rows(gives(4, false)), '4'],
    ['not-read', all.slice(0, 2), ''],
    ['not-read', [...all.slice(0, 2), { ...all[2]!, values: {} }], ''],
  ] as const)
    await plan([file(TASKS, columns(length), [...held])], (summary, node) => {
      const [calculation] = summary.calculations!;
      assert.deepEqual(calculation?.problems, [
        { reason: 'unknown', detail: '1' },
      ]);
      assert.deepEqual(calculation.unknown, { [reason]: 1 });
      const text = field(node(tasks), 'Hours')!;
      assert.equal(text.type, 'text');
      assert.deepEqual(
        [`One ${id(11)}`, `Two ${id(12)}`, `Three ${id(13)}`].map((row) =>
          cell(node(`Tasks/${row}.html`), text.id)
        ),
        ['5', '6', last]
      );
    });
});
