import assert from 'node:assert/strict';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { richTextContentSchema, SpecialId } from '@colanode/core';
import { YDoc } from '@colanode/crdt';

import {
  attributes,
  bodyMutations,
  meta,
  type PlannedNode,
} from './checkpoint';
import type { Target } from './transfer';

type Binding = { sha256: string; selection: { target: Target } };
type StoredNode = PlannedNode & { created: number };

export async function readLinkedRepairCandidate(
  originalOutput: string,
  proposedOutput: string,
  tablePath: string | undefined,
  binding: Binding
) {
  const originalPath = await realpath(join(originalOutput, 'migration.sqlite'));
  const proposedPath = await realpath(join(proposedOutput, 'migration.sqlite'));
  assert.notEqual(originalPath, proposedPath, 'Use a separately planned copy.');
  const original = new DatabaseSync(originalPath, { readOnly: true });
  try {
    const proposed = new DatabaseSync(proposedPath, { readOnly: true });
    try {
      original.exec('BEGIN');
      proposed.exec('BEGIN');
      verifyBindings(original, proposed, binding);
      return tablePath
        ? linkedRepairCandidate(original, proposed, tablePath, binding)
        : listProjectedTables(original, proposed);
    } finally {
      proposed.close();
    }
  } finally {
    original.close();
  }
}

function verifyBindings(
  original: DatabaseSync,
  proposed: DatabaseSync,
  binding: Binding
) {
  for (const db of [original, proposed]) {
    const saved = meta<Binding>(db, 'binding');
    assert(
      saved?.sha256 && saved.sha256 === binding.sha256,
      'ZIP fingerprints differ.'
    );
    assert.deepEqual(
      saved.selection.target,
      binding.selection.target,
      'Migration destinations differ.'
    );
  }
}

function listProjectedTables(original: DatabaseSync, proposed: DatabaseSync) {
  const entries: { tablePath: string; viewName: string }[] = [];
  const oldPath = original.prepare('SELECT * FROM nodes WHERE path=?');
  const views = proposed.prepare(
    "SELECT * FROM nodes WHERE path LIKE '%#linked-view' ORDER BY path"
  );
  for (const row of views.iterate()) {
    const planned = row as PlannedNode;
    const tablePath = planned.path.slice(0, -'#linked-view'.length);
    const view = attributes(planned);
    const oldCopy = oldPath.get(tablePath) as StoredNode | undefined;
    if (
      oldCopy?.created === 1 &&
      attributes(oldCopy).type === 'database' &&
      view.type === 'database_view' &&
      view.layout === 'table'
    ) {
      entries.push({ tablePath, viewName: view.name });
    }
  }
  return { schemaVersion: 1, status: 'candidate-list', entries } as const;
}

function linkedRepairCandidate(
  original: DatabaseSync,
  proposed: DatabaseSync,
  tablePath: string,
  binding: Binding
) {
  const selectedPath = /^(.*)#inline-db-[0-9]+$/.exec(tablePath)?.[1];
  assert(selectedPath, 'Select a page and table by archive path.');
  const oldPath = original.prepare('SELECT * FROM nodes WHERE path=?');
  const newId = proposed.prepare('SELECT * FROM nodes WHERE id=?');
  const newPath = proposed.prepare('SELECT * FROM nodes WHERE path=?');
  const page = readCreated(
    oldPath.get(selectedPath) as StoredNode | undefined,
    'original page'
  );
  const copy = readCreated(
    oldPath.get(tablePath) as StoredNode | undefined,
    'original inline database'
  );
  assert(
    attributes(page).type === 'page' &&
      attributes(copy).type === 'database' &&
      copy.parent_id === page.id,
    'The selected inline database must belong to the original page.'
  );

  const outstanding = original.prepare(
    'SELECT 1 FROM body_updates WHERE node_id=? AND saved=0 LIMIT 1'
  );
  assert(
    !outstanding.get(page.id),
    'The original page has unapplied body updates.'
  );
  const savedBody = new YDoc();
  for (const update of bodyMutations(original, page.id))
    savedBody.applyUpdate(update.data.data);
  const body = richTextContentSchema.parse(savedBody.getObject());
  const blocks = Object.values(body.blocks).filter(
    (block) =>
      block.type === 'database' &&
      block.attrs?.id === copy.id &&
      block.attrs?.inline === true
  );
  assert.equal(
    blocks.length,
    1,
    'Could not identify a single original database block.'
  );

  const projectionRow = newPath.get(tablePath + '#linked-view') as
    | PlannedNode
    | undefined;
  assert(
    projectionRow,
    'The new ZIP plan has no uniquely matched projected view for this table.'
  );
  const view = attributes(projectionRow);
  assert(
    view.type === 'database_view' &&
      view.layout === 'table' &&
      view.manualRowOrder?.length,
    'The new plan must contain a table projection with explicit row order.'
  );
  const sourcePlan = newId.get(view.parentId) as PlannedNode | undefined;
  assert(sourcePlan, 'The source database is missing from the new ZIP plan.');
  const source = readCreated(
    oldPath.get(sourcePlan.path) as StoredNode | undefined,
    'original source database'
  );
  const sourceFields = attributes(source);
  const plannedFields = attributes(sourcePlan);
  assert(
    source.id !== copy.id &&
      sourceFields.type === 'database' &&
      plannedFields.type === 'database',
    'The original source must be a different migrated database.'
  );

  const orderedRows = view.manualRowOrder.map((id) => {
    const planned = newId.get(id) as PlannedNode | undefined;
    assert(
      planned?.parent_id === sourcePlan.id,
      'A selected row is outside the new plan source database.'
    );
    const row = readCreated(
      oldPath.get(planned.path) as StoredNode | undefined,
      'original source record'
    );
    const oldAttrs = attributes(row);
    const plannedAttrs = attributes(planned);
    assert(
      oldAttrs.type === 'record' &&
        plannedAttrs.type === 'record' &&
        row.parent_id === source.id &&
        oldAttrs.databaseId === source.id &&
        oldAttrs.name === plannedAttrs.name,
      'A selected row does not match its original source database and name.'
    );
    return { id: row.id, name: oldAttrs.name };
  });
  assert.equal(
    new Set(orderedRows.map(({ id }) => id)).size,
    orderedRows.length,
    'The original record matches are not one-to-one.'
  );

  const columns = Object.values(view.fields ?? {})
    .filter(({ display }) => display)
    .sort((left, right) => {
      const a = left.index ?? '';
      const b = right.index ?? '';
      return a < b ? -1 : a > b ? 1 : 0;
    })
    .map(({ id, width }) => {
      if (id === SpecialId.Name)
        return {
          id,
          name: sourceFields.nameField?.name ?? 'Name',
          width: view.nameWidth,
        };
      const planned = plannedFields.fields[id];
      assert(
        planned,
        'A visible column is missing from the new ZIP plan source.'
      );
      const matches = Object.values(sourceFields.fields).filter(
        (field) => field.name === planned.name
      );
      assert.equal(
        matches.length,
        1,
        'A visible column does not match one original source field.'
      );
      const field = matches[0]!;
      return { id: field.id, name: field.name, type: field.type, width };
    });
  assert(
    columns.length &&
      new Set(columns.map(({ id }) => id)).size === columns.length,
    'The original column matches are not one-to-one.'
  );

  return {
    schemaVersion: 1,
    status: 'candidate',
    needsLiveReadback: true,
    source: { path: tablePath, zipSha256: binding.sha256 },
    workspaceId: binding.selection.target.workspaceId,
    pageId: page.id,
    blockId: blocks[0]!.id,
    oldCopyId: copy.id,
    sourceDatabaseId: source.id,
    name: view.name,
    selection: 'exported-row-snapshot',
    columns,
    rows: orderedRows,
  } as const;
}

function readCreated(row: StoredNode | undefined, name: string): StoredNode {
  assert(
    row?.created === 1,
    'Missing or unapplied ' + name + ' in the original checkpoint.'
  );
  return row;
}
