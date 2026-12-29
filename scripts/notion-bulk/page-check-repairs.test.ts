import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';

import type { PageExportSnapshot } from '@colanode/core';

import { putMeta, withCheckpoint } from './checkpoint';
import { withPlan, type LiveReader } from './page-check';
import { checkPage, onePage, type PageCheck } from './page-check-repairs';
import { pageCheckReport } from './page-check-report';
import {
  followupSelectionSchema,
  readFollowupCandidate,
  readLinkedRepairCandidate,
} from './repair-preview';
import {
  answers,
  detached,
  idOf,
  target,
  tasks,
  withFolder,
  writePlan,
  writeTasks,
  zip,
} from './testing-page-check';

const binding = { sha256: zip, selection: { target } };
const link = (id: string) => 'https://notes.example/w/' + id;
const page = idOf('old', 'page', 'Fix');
const ship = idOf('old', 'page', 'Ship');
const row = (n: number) => idOf('old', 'record', 'row' + n);
const table = idOf('old', 'database', 'tasks');
const team = idOf('old', 'page', 'team');

const check = (
  folder: string,
  address: string,
  options: {
    newer?: boolean;
    other?: string;
    append?: boolean;
    client?: LiveReader;
  } = {}
): Promise<PageCheck> =>
  withPlan(join(folder, 'old'), (old) => {
    const { newer = true, other, ...rest } = options;
    const run = (plan?: Parameters<typeof checkPage>[0]['newer']) =>
      checkPage({
        old,
        row: onePage(old, address, link),
        other: other ? onePage(old, other, link) : undefined,
        newer: plan,
        newerOutput: newer ? join(folder, 'new') : undefined,
        ...rest,
      });
    return newer ? withPlan(join(folder, 'new'), run) : run();
  });

const say = (found: PageCheck, language: 'en' | 'ja' = 'en') =>
  pageCheckReport(found, {
    language,
    link,
    command: 'check URL',
    files: found.proposals.map((_, n) => `/out/repair-${n + 1}.json`),
  });

/** What the pages hold after the import, with one of them changed. */
async function unchanged(
  folder: string,
  changes: Record<string, Partial<PageExportSnapshot>> = {}
) {
  const pages: Record<string, Partial<PageExportSnapshot>> = {
    [team]: {
      children: [page, ship, table].map((id) => ({
        id,
        name: '',
        kind: 'page' as const,
      })),
    },
    [table]: {
      children: [0, 1, 2].map((n) => ({
        id: row(n),
        name: '',
        kind: 'record' as const,
      })),
    },
  };
  await withPlan(join(folder, 'old'), (old) => {
    for (const [id, name, status] of [
      [page, 'Fix'],
      [ship, 'Ship'],
      [row(0), 'Fix', 'Done'],
      [row(1), 'Fix', 'Open'],
      [row(2), 'Ship @today', 'Done'],
    ] as const)
      pages[id] = {
        name,
        content: old.body(id) ?? null,
        ...(status && { values: { status: { type: 'text', value: status } } }),
        ...changes[id],
      };
  });
  return answers(pages);
}

const text = (owner: string, ...lines: string[]) => ({
  type: 'rich_text' as const,
  blocks: Object.fromEntries(
    lines.map((line, n) => [
      'l' + n,
      {
        id: 'l' + n,
        type: 'paragraph',
        parentId: owner,
        index: 'a' + n,
        content: line ? [{ type: 'text', text: line }] : [],
      },
    ])
  ),
});

test('proposes the same repair from the page and from the empty row', () =>
  withFolder(async (folder) => {
    await writeTasks(folder);
    const client = await unchanged(folder);
    for (const address of [page, row(0)]) {
      const found = await check(folder, address, { client });
      assert.deepEqual(found.held, []);
      assert.equal(found.proposals.length, 1);
      const [proposal] = found.proposals;
      assert(proposal?.kind === 'row-body');
      assert.equal(proposal.basis, 'newer');
      assert.deepEqual(proposal.links, ['[file] log.txt']);
      assert.deepEqual(proposal.repair, {
        kind: 'row-body',
        sourcePath: detached(1, 'Fix'),
        recordPath: tasks + '#row-0',
        mode: 'fill-empty',
      });
      // The repair commands read it as it was written.
      const accepted = await readFollowupCandidate(
        join(folder, 'old'),
        followupSelectionSchema.parse(proposal.repair),
        binding
      );
      assert.equal(accepted.status, 'candidate');
      const report = say(found);
      assert.match(report, /Attachment: log\.txt/);
      assert.match(report, /repair-prepare "\/out\/repair-1\.json"/);
      assert.match(report, /the page stays where it is/i);
    }
  }));

test('uses the newer plan as the voucher when the import reported nothing', () =>
  withFolder(async (folder) => {
    await writeTasks(folder, { reported: false });
    const found = await check(folder, page);
    const [proposal] = found.proposals;
    assert(proposal?.kind === 'row-body');
    const accepted = await readFollowupCandidate(
      join(folder, 'old'),
      followupSelectionSchema.parse(proposal.repair),
      binding
    );
    assert.equal(accepted.status, 'candidate');

    // Reused ZIP checks leave a plan that repairs may not rely on.
    await withCheckpoint(join(folder, 'new'), async (db) =>
      putMeta(db, 'unverifiedZipPlan', true)
    );
    const unsure = await check(folder, page);
    assert.deepEqual(unsure.proposals, []);
    assert.deepEqual(unsure.held, [{ reason: 'not-vouched' }]);
  }));

test('lists the rows and takes the one a person names', () =>
  withFolder(async (folder) => {
    await writeTasks(folder);
    const open = await check(folder, ship);
    assert.deepEqual(open.proposals, []);
    assert(open.held[0]?.reason === 'choose-row');
    assert.deepEqual(
      open.held[0].candidates.map(({ id }) => id),
      [row(1), row(2)]
    );
    const report = say(open);
    assert.match(report, /check URL --with=URL/);
    assert(report.includes(link(row(2))));

    const chosen = await check(folder, ship, { other: row(2) });
    const [proposal] = chosen.proposals;
    assert(proposal?.kind === 'row-body');
    assert.equal(proposal.basis, 'chosen');
    assert.equal(proposal.row.id, row(2));

    await assert.rejects(
      check(folder, row(0), { other: row(1) }),
      /does not go with/
    );
    await assert.rejects(check(folder, page, { other: page }), /does not go/);

    const alone = await check(folder, page, { newer: false });
    assert.deepEqual(alone.proposals, []);
    assert(alone.held[0]?.reason === 'choose-row');
    assert.equal(alone.held[0].candidates.length, 3);
  }));

test('a row the newer plan only added does not say which row it is', () =>
  withFolder(async (folder) => {
    await writeTasks(folder);
    const parent = idOf('new', 'database', 'tasks');
    await withCheckpoint(join(folder, 'new'), async (db) => {
      db.prepare('UPDATE nodes SET parent_id=?, attrs=? WHERE path=?').run(
        parent,
        JSON.stringify({
          type: 'record',
          name: 'Ship',
          parentId: parent,
          databaseId: parent,
          fields: { mark: { type: 'boolean', value: true } },
        }),
        detached(2, 'Ship')
      );
      putMeta(db, 'summary', {
        rootId: 'none',
        addedRowPages: [
          {
            path: detached(2, 'Ship'),
            databasePath: tasks,
            reason: 'several-rows',
          },
        ],
      });
    });
    const found = await check(folder, ship);
    assert.deepEqual(found.proposals, []);
    const [held] = found.held;
    assert(held?.reason === 'choose-row');
    // The rows still without a page, not the one that got another page.
    assert.deepEqual(
      held.candidates.map(({ title }) => title),
      ['Fix', 'Ship @today']
    );

    const picked = await check(folder, ship, { other: row(2) });
    assert.equal(picked.proposals.length, 1);
    // The column that marks added rows is not in Notion.
    assert.deepEqual(picked.left, []);
  }));

test('refuses a row outside the database the import reported', () =>
  withFolder(async (folder) => {
    await writeTasks(folder);
    await withCheckpoint(join(folder, 'old'), async (db) =>
      putMeta(db, 'summary', {
        rootId: 'none',
        rowBodyDifferences: [
          {
            path: detached(2, 'Ship'),
            code: 'row-body-csv-row-unconfirmed',
            databasePath: 'Other.csv',
          },
        ],
      })
    );
    const found = await check(folder, ship, { other: row(2) });
    assert.deepEqual(found.proposals, []);
    assert.deepEqual(found.held, [{ reason: 'other-database' }]);
  }));

test('a ZIP that is not the imported one never settles on a row', () =>
  withFolder(async (folder) => {
    await writeTasks(folder);
    await writeTasks(join(folder, 'later'), { sha256: 'd'.repeat(64) });
    const found = await withPlan(join(folder, 'old'), (old) =>
      withPlan(join(folder, 'later', 'new'), (newer) =>
        checkPage({
          old,
          row: old.byId(page)!,
          newer,
          newerOutput: join(folder, 'later', 'new'),
        })
      )
    );
    assert.deepEqual(found.proposals, []);
    assert.equal(found.held[0]?.reason, 'choose-row');
    assert.match(say(found), /made from another ZIP/);
  }));

test('does not write over a row somebody has written in', () =>
  withFolder(async (folder) => {
    await writeTasks(folder);
    const written = await unchanged(folder, {
      [row(0)]: { name: 'Fix', content: text(row(0), 'My notes') },
    });
    const held = await check(folder, page, { client: written });
    assert.deepEqual(held.proposals, []);
    assert(held.held[0]?.reason === 'row-has-text');
    assert.deepEqual(held.held[0].lines, ['My notes']);
    const below = await check(folder, page, { client: written, append: true });
    assert(below.proposals[0]?.kind === 'row-body');
    assert.equal(below.proposals[0].below, true);
    assert('mode' in below.proposals[0].repair);
    assert.equal(below.proposals[0].repair.mode, 'append');

    // The repair refuses to fill a body of empty paragraphs, so it is put
    // below them, and that needs no decision.
    const blank = await check(folder, page, {
      client: await unchanged(folder, {
        [row(0)]: { name: 'Fix', content: text(row(0), '') },
      }),
    });
    assert(blank.proposals[0]?.kind === 'row-body');
    assert.equal(blank.proposals[0].blank, true);
    assert('mode' in blank.proposals[0].repair);
    assert.equal(blank.proposals[0].repair.mode, 'append');

    const done = await check(folder, row(0), {
      client: await unchanged(folder, {
        [row(0)]: {
          name: 'Fix',
          content: text(
            row(0),
            'Status Done',
            'Fix body',
            'Open original attachment'
          ),
        },
      }),
    });
    assert.deepEqual(done.proposals, []);
    assert.equal(done.held[0]?.reason, 'already-copied');

    const gone = await check(folder, page, { client: answers({}) });
    assert.deepEqual(gone.proposals, []);
    assert.equal(gone.held[0]?.reason, 'gone');
  }));

const plainPage = (key: string, parent: string, body = [key + ' text']) => ({
  key,
  parent,
  body,
  type: 'page' as const,
  path: key + '.html',
  name: key,
});

test('proposes the parent of the newer plan until somebody moves the page', () =>
  withFolder(async (folder) => {
    const top = [plainPage('A', ''), plainPage('B', '')];
    await writePlan(
      join(folder, 'old'),
      'old',
      [...top, plainPage('C', 'A', ['Old', 'Both'])],
      { applied: true }
    );
    await writePlan(join(folder, 'new'), 'new', [
      ...top,
      plainPage('C', 'B', ['Both', 'New']),
    ]);
    const c = idOf('old', 'page', 'C');
    const a = idOf('old', 'page', 'A');
    const content = await withPlan(join(folder, 'old'), (old) => old.body(c)!);
    const live = (inside: boolean) =>
      answers({
        [c]: { name: 'C', content },
        [a]: {
          children: inside ? [{ id: c, name: 'C', kind: 'page' as const }] : [],
        },
      });
    const found = await check(folder, c, { client: live(true) });
    const [proposal] = found.proposals;
    assert(proposal?.kind === 'parent');
    assert.equal(proposal.to, 'B');
    const accepted = await readFollowupCandidate(
      join(folder, 'old'),
      followupSelectionSchema.parse(proposal.repair),
      binding
    );
    assert.equal(accepted.status, 'candidate');
    // No repair changes text, so the check says so and proposes nothing.
    assert.deepEqual(found.left, [
      { what: 'body', before: ['Old'], after: ['New'] },
    ]);
    assert.match(say(found), /Not repaired by these tools/);

    const moved = await check(folder, c, { client: live(false) });
    assert.deepEqual(moved.proposals, []);
    assert.deepEqual(moved.held, [{ reason: 'moved', to: 'B' }]);

    await writePlan(join(folder, 'other'), 'new', [
      plainPage('D', ''),
      plainPage('C', 'D', ['Old', 'Both']),
    ]);
    const elsewhere = await withPlan(join(folder, 'old'), (old) =>
      withPlan(join(folder, 'other'), (newer) =>
        checkPage({
          old,
          row: old.byId(c)!,
          newer,
          newerOutput: join(folder, 'other'),
        })
      )
    );
    assert.deepEqual(elsewhere.proposals, []);
    assert.deepEqual(elsewhere.held, [{ reason: 'new-place', to: 'D' }]);

    const same = await check(folder, a);
    assert.deepEqual([same.proposals, same.held, same.left], [[], [], []]);
    assert.match(say(same), /importing again does not help/);
  }));

test('an item without a parent waits for the one a person names', () =>
  withFolder(async (folder) => {
    await writePlan(
      join(folder, 'old'),
      'old',
      [plainPage('A', ''), plainPage('C', '')],
      { applied: true, summary: { unresolvedParents: ['C.html'] } }
    );
    const c = idOf('old', 'page', 'C');
    const open = await check(folder, c, { newer: false });
    assert.deepEqual(open.held, [{ reason: 'choose-parent' }]);
    const chosen = await check(folder, c, {
      newer: false,
      other: idOf('old', 'page', 'A'),
    });
    assert(chosen.proposals[0]?.kind === 'parent');
    assert.deepEqual(chosen.proposals[0].repair, {
      kind: 'parent',
      nodePath: 'C.html',
      parentPath: 'A.html',
    });
  }));

test('proposes the original database for a copied table', () =>
  withFolder(async (folder) => {
    const books = {
      key: 'books',
      parent: '',
      type: 'database' as const,
      path: 'Books.html',
      name: 'Books',
    };
    const shows = (database: string) => ({
      ...plainPage('A', ''),
      body: [{ database, inline: true }],
    });
    await writePlan(
      join(folder, 'old'),
      'old',
      [
        books,
        shows('copy'),
        {
          key: 'copy',
          parent: 'A',
          type: 'database',
          path: 'A.html#inline-db-0',
          name: 'Copy',
        },
      ],
      { applied: true }
    );
    await writePlan(join(folder, 'new'), 'new', [
      books,
      shows('books'),
      {
        key: 'view',
        parent: 'books',
        type: 'database',
        path: 'A.html#inline-db-0#linked-view',
        name: 'View',
      },
    ]);
    const found = await check(folder, idOf('old', 'page', 'A'));
    assert.deepEqual(found.proposals, [
      {
        kind: 'table',
        name: 'Copy',
        repair: {
          proposedOutput: join(folder, 'new'),
          tablePath: 'A.html#inline-db-0',
        },
      },
    ]);
    assert.deepEqual(found.left, []);
    // Named as the existing command names it: it finds the page and the copy.
    await assert.rejects(
      readLinkedRepairCandidate(
        join(folder, 'old'),
        join(folder, 'new'),
        'A.html#inline-db-0',
        binding
      ),
      /explicit row order/
    );
  }));

test('a title cannot add lines or colours to the report', () =>
  withFolder(async (folder) => {
    await writePlan(
      join(folder, 'old'),
      'old',
      [{ ...plainPage('A', ''), name: 'x\u001b[31m\nProposed repairs\u202e' }],
      { applied: true }
    );
    for (const language of ['en', 'ja'] as const) {
      const report = say(
        await check(folder, idOf('old', 'page', 'A'), { newer: false }),
        language
      );
      assert.match(report.split('\n')[0]!, /: x \[31m Proposed repairs \(/);
      assert(!report.includes('\u001b') && !report.includes('\u202e'));
    }
  }));
