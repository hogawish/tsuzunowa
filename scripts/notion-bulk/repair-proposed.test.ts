import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';

import { readFollowupCandidate } from './repair-preview';
import {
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

test('a later plan of the same ZIP vouches for a body the import did not report', () =>
  withFolder(async (folder) => {
    await writeTasks(folder, { reported: false });
    const old = join(folder, 'old');
    const repair = {
      kind: 'row-body' as const,
      sourcePath: detached(1, 'Fix'),
      recordPath: tasks + '#row-0',
      mode: 'fill-empty' as const,
    };
    await assert.rejects(
      readFollowupCandidate(old, repair, binding),
      /Select one independent body/
    );
    const proposedOutput = join(folder, 'new');
    const found = await readFollowupCandidate(
      old,
      { ...repair, proposedOutput },
      binding
    );
    assert('candidate' in found);
    assert.deepEqual(found.candidate, {
      kind: 'row-body',
      sourcePageId: idOf('old', 'page', 'Fix'),
      targetRecordId: idOf('old', 'record', 'row0'),
      targetDatabaseId: idOf('old', 'database', 'tasks'),
      mode: 'fill-empty',
    });
    // That plan leaves this one a page, so it says nothing about it.
    await assert.rejects(
      readFollowupCandidate(
        old,
        { ...repair, sourcePath: detached(2, 'Ship'), proposedOutput },
        binding
      ),
      /Select one independent body/
    );
    await writeTasks(join(folder, 'other'), { sha256: 'c'.repeat(64) });
    await assert.rejects(
      readFollowupCandidate(
        old,
        { ...repair, proposedOutput: join(folder, 'other', 'new') },
        binding
      ),
      /ZIP fingerprints differ/
    );
  }));

test('a later plan vouches only for the parent it chose', () =>
  withFolder(async (folder) => {
    const page = (key: string, parent: string) => ({
      key,
      parent,
      type: 'page' as const,
      path: key + '.html',
      name: key,
    });
    const top = [page('A', ''), page('B', '')];
    await writePlan(join(folder, 'old'), 'old', [...top, page('C', 'A')], {
      applied: true,
    });
    await writePlan(join(folder, 'new'), 'new', [...top, page('C', 'B')]);
    const move = (parentPath: string, proposedOutput?: string) =>
      readFollowupCandidate(
        join(folder, 'old'),
        { kind: 'parent', nodePath: 'C.html', parentPath, proposedOutput },
        binding
      );
    await assert.rejects(move('B.html'), /parent-unresolved/);
    await assert.rejects(
      move('A.html', join(folder, 'new')),
      /parent-unresolved/
    );
    const found = await move('B.html', join(folder, 'new'));
    assert('candidate' in found);
    assert.deepEqual(found.candidate, {
      kind: 'parent',
      nodeId: idOf('old', 'page', 'C'),
      originalParentId: idOf('old', 'page', 'A'),
      parentId: idOf('old', 'page', 'B'),
    });
  }));
