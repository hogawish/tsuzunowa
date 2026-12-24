import assert from 'node:assert/strict';
import test from 'node:test';

import { unifyNotionSources } from './source-union.mjs';
const one = {
  id: 'a'.repeat(32),
  format: 'document',
  path: 'a/Page.html',
  content: 'body',
  references: 'media',
};
test('canonical identity and matching evidence merge once, independent of input order', () => {
  const copies = [
    one,
    {
      ...one,
      path: 'b/Page.html',
      parents: ['page:parent'],
      localHierarchy: true,
    },
  ];
  const forward = unifyNotionSources(copies),
    reverse = unifyNotionSources([...copies].reverse());
  assert.deepEqual(forward, reverse);
  assert.deepEqual([...forward.aliases], [['a/Page.html', 'b/Page.html']]);
  assert.deepEqual(forward.conflicts, []);
  assert.deepEqual(
    unifyNotionSources([
      one,
      { ...one, id: 'b'.repeat(32), path: 'c/Other.html' },
    ]).aliases,
    new Map()
  );
});

test('shared API ownership does not outrank the physical folder copy', () => {
  for (const relation of ['parents', 'owners']) {
    const result = unifyNotionSources([
      { ...one, [relation]: ['same-api-answer'] },
      {
        ...one,
        path: 'z/Nested.html',
        [relation]: ['same-api-answer'],
        localHierarchy: true,
      },
    ]);
    assert.deepEqual(result.representatives, ['z/Nested.html']);
  }
});
test('versions, reference bytes, actual parents and row owners are held without choosing a winner', () => {
  for (const [change, reason] of [
    [{ content: 'new body' }, 'content-conflict'],
    [{ references: 'different media bytes' }, 'reference-conflict'],
    [{ parents: ['page:elsewhere'] }, 'parent-conflict'],
    [{ owners: ['database:elsewhere'] }, 'row-owner-conflict'],
  ]) {
    const result = unifyNotionSources([
      {
        ...one,
        ...(reason === 'parent-conflict'
          ? { parents: ['page:parent'] }
          : reason === 'row-owner-conflict'
            ? { owners: ['database:owner'] }
            : {}),
      },
      { ...one, ...change, path: 'b/Page.html' },
    ]);
    assert.equal(result.conflicts[0].reason, reason);
    assert.equal(result.held.size, 2);
    assert.equal(result.aliases.size, 0);
  }
});
test('ZIP entry times never authorize a conflicting source replacement', () => {
  const old = { ...one, source: 'a', modified: 1, weight: 9 };
  const later = {
    ...one,
    path: 'b/Page.html',
    content: 'new body',
    source: 'b',
    modified: 2,
    weight: 1,
  };
  const result = unifyNotionSources([old, later]);
  assert.equal(result.conflicts[0].reason, 'content-conflict');
  assert.equal(result.held.size, 2);
  assert.deepEqual(result.versions, []);
  // Equal copies stay with the fullest export, however late the other is.
  const equal = unifyNotionSources([old, { ...later, content: 'body' }]);
  assert.deepEqual(equal.representatives, [old.path]);
  assert.deepEqual(equal.versions, []);
  for (const change of [
    { modified: 1 },
    { modified: undefined },
    { source: 'a' },
  ])
    assert.equal(
      unifyNotionSources([old, { ...later, ...change }]).conflicts[0].reason,
      'content-conflict'
    );
});
test('a CSV and its HTML companion remain distinct representations of one logical database', () => {
  const result = unifyNotionSources([
    one,
    { ...one, format: 'csv', path: 'b/Db.csv', content: 'csv data' },
  ]);
  assert.equal(result.conflicts.length, 0);
  assert.equal(result.representatives.length, 2);
});

test('one source ID cannot be both a record and a database, including across representations', () => {
  const result = unifyNotionSources([
    { ...one, kind: 'record' },
    { ...one, format: 'csv', kind: 'database', path: 'b/Db.csv' },
  ]);
  assert.equal(result.conflicts[0].reason, 'source-kind-conflict');
  assert.equal(result.held.size, 2);
  assert.equal(result.aliases.size, 0);
  assert.throws(
    () => unifyNotionSources([{ ...one, references: undefined }]),
    /evidence/
  );
});

test('CSV and HTML database representations cannot disagree about the actual parent', () => {
  const result = unifyNotionSources([
    { ...one, kind: 'database', parents: ['page:one'] },
    {
      ...one,
      kind: 'database',
      format: 'csv',
      path: 'b/DB.csv',
      parents: ['page:two'],
    },
  ]);
  assert.equal(result.conflicts[0].reason, 'parent-conflict');
  assert.equal(result.conflicts[0].format, 'mixed');
  assert.equal(result.held.size, 2);
  assert.equal(result.representatives.length, 0);
});

test('a preferred export settles differing content, never ownership', () => {
  const id = 'c'.repeat(32);
  const copy = (source, content, rest = {}) => ({
    id,
    format: 'document',
    path: source + '/page.html',
    content,
    references: 'none',
    source,
    ...rest,
  });
  const copies = [copy('a', 'one'), copy('b', 'two'), copy('c', 'three')];
  for (const [prefer, used] of [
    [['b'], 'b'],
    [['c', 'a'], 'c'],
    [['absent', 'a'], 'a'],
  ]) {
    const result = unifyNotionSources(copies, { prefer });
    assert.deepEqual(result.conflicts, []);
    assert.equal(result.held.size, 0);
    assert.deepEqual(result.representatives, [used + '/page.html']);
    assert.equal(result.aliases.size, 2);
    assert.equal(result.versions[0].unused.length, 2);
  }
  for (const options of [undefined, {}, { prefer: ['absent'] }])
    assert.equal(unifyNotionSources(copies, options).held.size, 3);
  // Two copies of the preferred export that differ are no answer.
  assert.equal(
    unifyNotionSources(
      [...copies, { ...copy('a', 'four'), path: 'a/again.html' }],
      { prefer: ['a'] }
    ).held.size,
    4
  );
  const owners = unifyNotionSources(
    [
      copy('a', 'one', { owners: ['database:1'] }),
      copy('b', 'two', { owners: ['database:2'] }),
    ],
    { prefer: ['a'] }
  );
  assert.equal(owners.conflicts[0].reason, 'row-owner-conflict');
  assert.equal(owners.held.size, 2);
});
