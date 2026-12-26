import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';

import { richTextContentSchema } from '@colanode/core';
import { YDoc } from '@colanode/crdt';

import {
  bodyMutations,
  commit,
  hasMigrationWrites,
  meta,
  putMeta,
} from './checkpoint';
import { planDocument } from './document-updates';
import type { Target } from './transfer';

export const PLACEHOLDER_WORKSPACE_ID = 'importplaceholderworkspacewc';
export const PLACEHOLDER_PARENT_ID = 'importplaceholderparentpagepg';

// Only the importer adds this attribute, while resolving an archive link.
// It is removed before any body update can reach the server.
export const DESTINATION_LINK_ATTRIBUTE = 'importDestinationNodeId';

export function plannedHref(nodeId: string, blockId?: string) {
  return (
    '/' +
    PLACEHOLDER_WORKSPACE_ID +
    '/' +
    nodeId +
    (blockId ? '#block=' + blockId : '')
  );
}

export function portablePlan(db: DatabaseSync) {
  return meta<boolean>(db, 'portableDestination') === true;
}

export function bindParentId(plannedParentId: string, parentId: string) {
  return plannedParentId === PLACEHOLDER_PARENT_ID ? parentId : plannedParentId;
}

/**
 * Bind only links identified by the importer, using the decoded document.
 * Re-encode affected documents once, before any remote write, and persist
 * their mutation and CRDT identities atomically with the destination.
 * Subsequent attempts reuse exactly the saved updates, including split bodies.
 */
export function bindDestination(db: DatabaseSync, target: Target) {
  const pinned = meta<Target>(db, 'destination');
  if (pinned) {
    assert.deepEqual(pinned, target, 'Migration destinations differ.');
    assert(
      !db
        .prepare('SELECT 1 FROM nodes WHERE parent_id=?')
        .get(PLACEHOLDER_PARENT_ID),
      'This pinned plan lacks safely bound bodies. Review it before retrying.'
    );
    return;
  }

  if (!portablePlan(db)) {
    // A pre-portability plan already contains its actual parent and hrefs.
    // An experimental placeholder plan without provenance cannot be bound.
    assert(
      !db
        .prepare('SELECT 1 FROM nodes WHERE parent_id=?')
        .get(PLACEHOLDER_PARENT_ID),
      'This portable plan lacks link provenance. Create a new plan.'
    );
    const saved = meta<{ selection: { target: Target } }>(db, 'binding');
    if (saved)
      assert.deepEqual(
        saved.selection.target,
        target,
        'Migration destinations differ.'
      );
    commit(db, () => putMeta(db, 'destination', target));
    return;
  }

  assert(!hasMigrationWrites(db), 'Cannot bind a plan with migration writes.');
  commit(db, () => {
    const pending = db
      .prepare('SELECT node_id FROM destination_links')
      .all() as { node_id: string }[];
    const removeUpdates = db.prepare(
      'DELETE FROM body_updates WHERE node_id=?'
    );
    const insertUpdate = db.prepare(
      'INSERT INTO body_updates(node_id,position,payload) VALUES(?,?,?)'
    );
    for (const { node_id: nodeId } of pending) {
      const doc = new YDoc(
        [...bodyMutations(db, nodeId)].map(({ data }) => data.data)
      );
      const content = richTextContentSchema.parse(doc.getObject());
      let found = false;
      for (const block of Object.values(content.blocks)) {
        for (const leaf of block.content ?? []) {
          for (const mark of leaf.marks ?? []) {
            if (
              mark.type !== 'link' ||
              !mark.attrs ||
              !(DESTINATION_LINK_ATTRIBUTE in mark.attrs)
            )
              continue;
            const { [DESTINATION_LINK_ATTRIBUTE]: id, ...attrs } = mark.attrs;
            const [page, hash] = String(attrs.href).split(
              /(?=#block=[a-z0-9]+$)/
            );
            assert(
              typeof id === 'string' && page === plannedHref(id),
              'Invalid planned link.'
            );
            assert(
              db.prepare('SELECT 1 FROM nodes WHERE id=?').get(id),
              'Missing planned link destination.'
            );
            mark.attrs = {
              ...attrs,
              href: '/' + target.workspaceId + '/' + id + (hash ?? ''),
            };
            found = true;
          }
        }
      }
      assert(found, 'Missing planned link provenance.');
      const plan = planDocument(nodeId, content.blocks);
      assert(
        !plan.blocked,
        'Bound document exceeds the mutation limit: ' + nodeId
      );
      removeUpdates.run(nodeId);
      for (const [position, mutation] of plan.updates.entries())
        insertUpdate.run(nodeId, position, JSON.stringify(mutation));
    }
    const result = db
      .prepare(
        "UPDATE nodes SET parent_id=?, attrs=json_set(attrs,'$.parentId',?) WHERE path='#root' AND parent_id=?"
      )
      .run(target.parentId, target.parentId, PLACEHOLDER_PARENT_ID);
    assert.equal(result.changes, 1, 'Missing portable root.');
    db.exec('DELETE FROM destination_links');
    putMeta(db, 'destination', target);
  });
}
