import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { compareSides, findPage, readLive, withPlan } from './page-check';
import { pagesForRow, rowsForPage } from './page-check-pairs';
import {
  answers,
  detached,
  idOf,
  notion,
  target,
  tasks,
  withFolder,
  writeTasks,
} from './testing-page-check';

const fix = idOf('old', 'page', 'Fix');

test('finds the imported page behind an address and leaves the plan as it was', () =>
  withFolder(async (folder) => {
    await writeTasks(folder);
    const old = join(folder, 'old');
    const before = await readFile(join(old, 'migration.sqlite'));
    const names = await readdir(old);
    await withPlan(old, (plan) => {
      const id = (address: string) => {
        const found = findPage(plan, address);
        assert.equal(found.status, 'found');
        return found.status === 'found' && found.row.id;
      };
      const base = 'https://notes.example/' + target.workspaceId + '/';
      assert.equal(id(base + fix), fix);
      assert.equal(id(base + fix + '?x=1#block=abc'), fix);
      assert.equal(
        id('https://notes.example/workspace/u/' + fix + '/modal/' + fix),
        fix
      );
      assert.equal(id(fix), fix);
      assert.equal(id('https://www.notion.so/Fix-' + notion(1)), fix);
      // The path of the database also carries its ID, and names its rows.
      assert.equal(
        id('https://www.notion.so/' + notion(9)),
        idOf('old', 'database', 'tasks')
      );
      assert.throws(
        () => findPage(plan, 'https://www.notion.so/' + notion(7)),
        /made nothing/
      );
      assert.throws(
        () => findPage(plan, 'https://x.example/' + 'z'.repeat(26) + 'pg'),
        /did not make that page/
      );
      assert.throws(
        () =>
          findPage(plan, 'https://x.example/' + 'z'.repeat(26) + 'wc/' + fix),
        /another workspace/
      );
      assert.throws(() => findPage(plan, base), /Give the address/);
    });
    assert.deepEqual(await readFile(join(old, 'migration.sqlite')), before);
    assert.deepEqual(await readdir(old), names);
  }));

test('tells two readings of one export apart by what they show', () =>
  withFolder(async (folder) => {
    await writeTasks(folder);
    await withPlan(join(folder, 'old'), (old) =>
      withPlan(join(folder, 'new'), (newer) => {
        const path = detached(1, 'Fix');
        const was = old.side(old.byPath(path)!);
        const is = newer.side(newer.byPath(path)!);
        assert.deepEqual(was.place, ['Team']);
        assert.deepEqual(compareSides(was, is), [
          { what: 'kind', before: ['page'], after: ['record'] },
          { what: 'place', before: ['Team'], after: ['Team / Tasks'] },
          { what: 'values', before: [], after: ['Status: Done'] },
          { what: 'body', before: ['Status Done'], after: [] },
        ]);
        // The IDs differ between the two, and nothing else does.
        assert.deepEqual(
          compareSides(
            old.side(old.byPath('Team.html')!),
            newer.side(newer.byPath('Team.html')!)
          ),
          []
        );
      })
    );
  }));

test('says what people changed since the import', () =>
  withFolder(async (folder) => {
    await writeTasks(folder);
    await withPlan(join(folder, 'old'), async (plan) => {
      const row = plan.byId(fix)!;
      const content = plan.body(fix)!;
      const team = idOf('old', 'page', 'team');
      const inside = {
        children: [{ id: fix, name: 'Fix', kind: 'page' as const }],
      };
      const same = await readLive(
        answers({ [fix]: { name: 'Fix', content }, [team]: inside }),
        plan,
        row
      );
      assert(same.status === 'read');
      assert.deepEqual(
        [same.changes, same.resaved, same.moved],
        [[], false, false]
      );

      // The editor saves an empty paragraph the import did not write.
      const empty = { id: 'e', type: 'paragraph', parentId: fix, index: 'z' };
      const opened = await readLive(
        answers({
          [fix]: {
            name: 'Fix',
            content: { ...content, blocks: { ...content.blocks, e: empty } },
          },
          [team]: inside,
        }),
        plan,
        row
      );
      assert(opened.status === 'read');
      assert.deepEqual([opened.changes, opened.resaved], [[], true]);

      const written = { ...empty, content: [{ type: 'text', text: 'More' }] };
      const edited = await readLive(
        answers({
          [fix]: {
            name: 'Fixed',
            content: { ...content, blocks: { ...content.blocks, e: written } },
          },
          [team]: {},
        }),
        plan,
        row
      );
      assert(edited.status === 'read');
      assert.deepEqual(edited.changes, [
        { what: 'title', before: ['Fix'], after: ['Fixed'] },
        { what: 'body', before: [], after: ['More'] },
      ]);
      assert.equal(edited.moved, true);
      assert.deepEqual(await readLive(answers({}), plan, row), {
        status: 'unavailable',
      });
    });
  }));

test('pairs a page with the one row a newer reading joined it to', () =>
  withFolder(async (folder) => {
    await writeTasks(folder);
    await withPlan(join(folder, 'old'), (old) =>
      withPlan(join(folder, 'new'), (newer) => {
        const page = (n: number, title: string) =>
          old.byPath(detached(n, title))!;
        const row = (n: number) => old.byPath(tasks + '#row-' + n)!;
        const paths = (found: { path: string }[]) => found.map((r) => r.path);

        const joined = rowsForPage(old, page(1, 'Fix'), newer);
        assert.equal(joined.decided?.path, row(0).path);
        // Two rows are called Fix. Without the newer reading nothing tells
        // them apart, and a title alone never decides.
        const alone = rowsForPage(old, page(1, 'Fix'));
        assert.equal(alone.decided, undefined);
        assert.deepEqual(paths(alone.candidates), [
          row(0).path,
          row(1).path,
          row(2).path,
        ]);
        // The newer reading could not place this one either.
        const unplaced = rowsForPage(old, page(2, 'Ship'), newer);
        assert.equal(unplaced.decided, undefined);
        assert.deepEqual(paths(unplaced.candidates), [
          row(1).path,
          row(2).path,
        ]);

        assert.equal(
          pagesForRow(old, row(0), newer).decided?.path,
          page(1, 'Fix').path
        );
        const open = pagesForRow(old, row(2), newer);
        assert.equal(open.decided, undefined);
        assert.deepEqual(paths(open.candidates), [page(2, 'Ship').path]);
      })
    );
  }));
