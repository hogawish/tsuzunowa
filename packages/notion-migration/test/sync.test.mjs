import assert from 'node:assert/strict';
import { test } from 'node:test';

import { automaticSyncEnabled, planFieldSync } from '../src/sync.mjs';

const state = () => ({
  source: { title: 'Notion before', status: 'Open', owner: ['member'] },
  destination: { title: 'ZIP before', status: 'Open', owner: ['member'] },
});

test('initially different baselines stay untouched until that source field changes', () => {
  const s = state(),
    local = { ...s.destination, title: 'local edit' };
  const plan = planFieldSync(s, s.source, local);
  assert.deepEqual(plan.next, {});
  assert.deepEqual(plan.confirmed, s);
  const changed = planFieldSync(
    s,
    { ...s.source, title: 'Notion after' },
    local
  );
  assert.deepEqual(changed.conflicts, [
    { key: 'title', code: 'destination-changed' },
  ]);
  assert.deepEqual(changed.next, {});
});

test('independent source changes update only unchanged destination fields', () => {
  const s = state();
  const plan = planFieldSync(
    s,
    { ...s.source, title: 'After', status: 'Done' },
    { ...s.destination, owner: ['local-person'] }
  );
  assert.deepEqual(plan.next, { title: 'After', status: 'Done' });
  assert.deepEqual(plan.expected, { title: 'ZIP before', status: 'Open' });
  assert.deepEqual(plan.confirmed.destination.owner, ['member']);
  assert.deepEqual(s, state()); // pure: a preview never mutates the checkpoint
});

test('clears are explicit values, missing projections are not clears', () => {
  const s = state();
  const clear = planFieldSync(s, { ...s.source, owner: [] }, s.destination);
  assert.deepEqual(clear.next, { owner: [] });
  const absent = planFieldSync(
    s,
    { title: s.source.title, status: s.source.status },
    s.destination
  );
  assert.deepEqual(absent.next, {});
  assert.deepEqual(absent.conflicts, [
    { key: 'owner', code: 'projection-incomplete' },
  ]);
});

test('lost write acknowledgement is reconciled without another write', () => {
  const s = state(),
    next = { ...s.source, title: 'After' };
  const first = planFieldSync(s, next, s.destination);
  const saved = { ...s.destination, ...first.next };
  const retry = planFieldSync(first.checkpoint, next, saved);
  assert.deepEqual(retry.next, {});
  assert.deepEqual(retry.confirmed.source.title, 'After');
  assert.deepEqual(retry.confirmed.destination.title, 'After');
  assert.equal(retry.confirmed.pending, undefined);
});

test('a newer source after an acknowledged or lost-reply write never rolls back the destination', () => {
  const s = state(),
    first = planFieldSync(
      s,
      { ...s.source, title: 'Version 2' },
      s.destination
    );
  const retry = planFieldSync(
    first.checkpoint,
    { ...s.source, title: 'Version 3' },
    { ...s.destination, title: 'Version 2' }
  );
  assert.deepEqual(retry.expected, { title: 'Version 2' });
  assert.deepEqual(retry.next, { title: 'Version 3' });
});

test('a local edit after an unconfirmed write is held across repeated retries', () => {
  const s = state(),
    source = { ...s.source, title: 'Version 2' };
  const first = planFieldSync(s, source, s.destination);
  let checkpoint = first.checkpoint;
  for (let i = 0; i < 3; i++) {
    const retry = planFieldSync(checkpoint, source, {
      ...s.destination,
      title: 'Local version',
    });
    assert.deepEqual(retry.next, {});
    assert.equal(retry.conflicts[0].code, 'destination-changed');
    assert.deepEqual(retry.checkpoint.pending, first.checkpoint.pending);
    checkpoint = retry.confirmed;
  }
});

test('a changed source cannot reuse an unapplied old intent', () => {
  const s = state(),
    first = planFieldSync(
      s,
      { ...s.source, title: 'Version 2' },
      s.destination
    );
  const retry = planFieldSync(
    first.checkpoint,
    { ...s.source, title: 'Version 3' },
    s.destination
  );
  assert.deepEqual(retry.next, {});
  assert.equal(retry.conflicts[0].code, 'source-changed-with-pending-write');
});

test('one conflicted field does not prevent independent changes; its baseline is retained', () => {
  const s = state();
  const plan = planFieldSync(
    s,
    { ...s.source, title: 'After', status: 'Done' },
    { ...s.destination, title: 'Local' }
  );
  assert.deepEqual(plan.next, { status: 'Done' });
  assert.equal(plan.confirmed.destination.title, 'ZIP before');
  assert.equal(plan.confirmed.source.title, 'Notion before');
});

test('matching destination and changed source can be confirmed without a write', () => {
  const s = state(),
    next = { ...s.source, title: 'Already saved' };
  const p = planFieldSync(s, next, {
    ...s.destination,
    title: 'Already saved',
  });
  assert.deepEqual(p.next, {});
  assert.equal(p.confirmed.source.title, 'Already saved');
  assert.equal(p.confirmed.destination.title, 'Already saved');
});

test('newly readable fields require a reviewed baseline', () => {
  const s = state();
  const p = planFieldSync(
    s,
    { ...s.source, extra: 'value' },
    { ...s.destination, extra: '' }
  );
  assert.deepEqual(p.next, {});
  assert.equal(p.conflicts[0].code, 'baseline-missing');
});

test('workspace master pause and nearest explicit object policy have stable precedence', () => {
  assert.equal(automaticSyncEnabled(false, ['on']), false);
  assert.equal(automaticSyncEnabled(true, ['inherit', 'off', 'on']), false);
  assert.equal(automaticSyncEnabled(true, ['on', 'off']), true);
  assert.equal(automaticSyncEnabled(true, ['inherit', 'inherit']), true);
  assert.throws(() => automaticSyncEnabled(true, ['unexpected']));
});
