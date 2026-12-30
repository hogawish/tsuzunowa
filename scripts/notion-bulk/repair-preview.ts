import assert from 'node:assert/strict';
import { realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { z } from 'zod/v4';

import {
  notionRepairFollowupInputSchema,
  richTextContentSchema,
  SpecialId,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';

import {
  attributes,
  bodyMutations,
  hasMigrationWrites,
  meta,
  requireCheckedZip,
  requireCompletedPlan,
  requireVerifiedZipChecks,
  type PlannedNode,
} from './checkpoint';
import { portablePlan } from './destination';
import type { PlanSummary } from './plan';
import type { Target } from './transfer';
import { notionId, stem } from '../../packages/ui/src/lib/notion-import-html';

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

const archivePath = z.string().min(1);
// A separate plan of the same ZIP, made by a later version of the importer.
// It vouches for an item the original import did not report.
const proposedOutput = z.string().refine(isAbsolute).optional();
export const followupSelectionSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('row-body'),
    sourcePath: archivePath,
    recordPath: archivePath.optional(),
    mode: z.enum(['fill-empty', 'append']).default('fill-empty'),
    proposedOutput,
  }),
  z.strictObject({
    kind: z.literal('parent'),
    nodePath: archivePath,
    parentPath: archivePath,
    proposedOutput,
  }),
  // Views the planner made for a table embedded in a page, taken in a fixed
  // order so a run can be repeated and resumed. The batch is the operator's
  // place in that order; marking the same batch twice changes nothing.
  z.strictObject({
    kind: z.literal('inline-views'),
    batch: z.number().int().min(0).default(0),
    size: z.number().int().min(1).max(200).default(200),
  }),
  z.strictObject({
    kind: z.literal('column'),
    databasePath: archivePath,
    fieldName: archivePath,
    fieldType: z.enum(['select', 'multi_select', 'date']),
    multiSelectFormat: z.enum(['json', 'comma-separated']).optional(),
    recordPaths: z.array(archivePath).min(1).max(200).optional(),
    afterRecordPath: archivePath.optional(),
  }),
]);

export async function readFollowupCandidate(
  output: string,
  selection: z.infer<typeof followupSelectionSchema>,
  binding: Binding
) {
  const checkpoint = await realpath(join(output, 'migration.sqlite'));
  const db = new DatabaseSync(checkpoint, { readOnly: true });
  try {
    db.exec('BEGIN');
    verifyBinding(db, binding);
    const summary = meta<PlanSummary>(db, 'summary');
    assert(summary, 'Run plan and apply before preparing repairs.');
    const byPath = db.prepare('SELECT * FROM nodes WHERE path=?');
    const applied = (path: string) =>
      readCreated(byPath.get(path) as StoredNode | undefined, path);
    const wrap = (input: unknown, evidence: unknown) => ({
      schemaVersion: 1,
      status: 'candidate',
      needsLiveReadback: true,
      source: { zipSha256: binding.sha256, selection, evidence },
      candidate: notionRepairFollowupInputSchema.parse(input),
    });

    switch (selection.kind) {
      case 'row-body': {
        const matches = (summary.rowBodyDifferences ?? []).filter(
          (item) => item.path === selection.sourcePath
        );
        const planned =
          matches.length === 0 && selection.proposedOutput
            ? await readProposed(
                output,
                selection.proposedOutput,
                binding,
                selection.sourcePath
              )
            : undefined;
        assert(
          matches.length === 1 || planned?.type === 'record',
          'Select one independent body from the original row-body differences, or one that the plan in proposedOutput made a row.'
        );
        const warning = matches[0] ?? {
          code: 'row-in-proposed-plan',
          databasePath: planned!.parentPath,
        };
        const source = applied(selection.sourcePath);
        const page = attributes(source);
        assert(
          page.type === 'page',
          'Select an original independent page body.'
        );
        const owner = warning.databasePath
          ? applied(warning.databasePath)
          : null;
        assert(
          !owner || attributes(owner).type === 'database',
          'The known owning database is unavailable.'
        );
        const evidence = {
          code: warning.code,
          databasePath: warning.databasePath,
          notionPageId: source.source_id ?? notionId(stem(source.path)) ?? null,
        };
        if (!selection.recordPath) {
          // The title is a review aid only. Always require an explicit selection,
          // even when only one row has the title.
          const query = db.prepare(`
            SELECT path, id, source_id, parent_id FROM nodes
            WHERE created=1 AND json_extract(attrs,'$.type')='record'
              AND json_extract(attrs,'$.name')=? AND (? IS NULL OR parent_id=?)
            ORDER BY path
          `);
          const choices = query.all(
            page.name,
            owner?.id ?? null,
            owner?.id ?? null
          );
          return {
            schemaVersion: 1,
            status: 'candidate-list',
            source: { zipSha256: binding.sha256, selection, evidence },
            choices,
          } as const;
        }

        const target = applied(selection.recordPath);
        const record = attributes(target);
        assert(record.type === 'record', 'Select an original database record.');
        assert(
          !owner ||
            (owner.id === record.databaseId && owner.id === target.parent_id),
          'The selected record is outside the known owning database.'
        );
        return wrap(
          {
            kind: selection.kind,
            sourcePageId: source.id,
            targetRecordId: target.id,
            targetDatabaseId: record.databaseId,
            mode: selection.mode,
          },
          {
            ...evidence,
            selectedNotionRowId:
              target.source_id ?? notionId(stem(target.path)) ?? null,
          }
        );
      }
      case 'parent': {
        const reported = (summary.unresolvedParents ?? []).includes(
          selection.nodePath
        );
        const planned =
          !reported && selection.proposedOutput
            ? await readProposed(
                output,
                selection.proposedOutput,
                binding,
                selection.nodePath
              )
            : undefined;
        assert(
          reported || planned?.parentPath === selection.parentPath,
          'Select an item listed as parent-unresolved by the original import, or one that the plan in proposedOutput placed under the selected parent.'
        );
        const source = applied(selection.nodePath);
        const parentId =
          selection.parentPath === '.'
            ? binding.selection.target.parentId
            : applied(selection.parentPath).id;
        const type = attributes(source).type;
        assert(
          type === 'page' || type === 'database',
          'Select an original page or database.'
        );
        return wrap(
          {
            kind: selection.kind,
            nodeId: source.id,
            originalParentId: source.parent_id,
            parentId,
          },
          {
            code: reported ? 'parent-unresolved' : 'parent-in-proposed-plan',
            notionId: source.source_id ?? notionId(stem(source.path)) ?? null,
          }
        );
      }
      case 'inline-views': {
        // The planner names these views by their own path, so the order is
        // the checkpoint's and does not depend on when the run happens.
        const rows = db
          .prepare(
            `
            SELECT path, id, parent_id FROM nodes
            WHERE created=1 AND path LIKE '%#linked-view'
              AND json_extract(attrs,'$.type')='database_view'
            ORDER BY path
          `
          )
          .all() as Pick<StoredNode, 'path' | 'id' | 'parent_id'>[];
        const start = selection.batch * selection.size;
        const chosen = rows.slice(start, start + selection.size);
        assert(
          chosen.length > 0,
          'No embedded views in this batch. ' +
            rows.length +
            ' were planned in all.'
        );
        const views = chosen.map((view) => {
          // A projected view's path is the embedded table's path with a
          // suffix, and that table lives in the page the body belongs to.
          const pagePath = view.path.slice(0, view.path.indexOf('#'));
          const page = applied(pagePath);
          assert(
            attributes(page).type === 'page',
            'The page holding an embedded view is not a page: ' + pagePath
          );
          assert(
            !db
              .prepare(
                'SELECT 1 FROM body_updates WHERE node_id=? AND saved=0 LIMIT 1'
              )
              .get(page.id),
            'The page holding an embedded view has unapplied body updates: ' +
              pagePath
          );
          const body = new YDoc();
          for (const update of bodyMutations(db, page.id))
            body.applyUpdate(update.data.data);
          // A page with no readable body shows no block, and says so
          // through the count below rather than a parser's complaint.
          const parsed = richTextContentSchema.safeParse(body.getObject());
          const blocks = parsed.success
            ? Object.values(parsed.data.blocks)
            : [];
          const shown = blocks.filter(
            (block) =>
              (block.attrs as Record<string, unknown> | undefined)
                ?.sourceViewId === view.id
          );
          assert(
            shown.length === 1,
            'Expected one block showing ' +
              view.path +
              ', found ' +
              shown.length
          );
          return {
            pageId: page.id,
            blockId: shown[0]!.id,
            viewId: view.id,
            databaseId: view.parent_id,
          };
        });
        return wrap(
          { kind: selection.kind, views },
          {
            plannedViews: rows.length,
            batch: selection.batch,
            batches: Math.ceil(rows.length / selection.size),
            firstPath: chosen[0]!.path,
            lastPath: chosen.at(-1)!.path,
          }
        );
      }
      case 'column': {
        const database = applied(selection.databasePath);
        const original = attributes(database);
        assert(original.type === 'database', 'Select an original database.');
        const fields = Object.values(original.fields).filter(
          (field) => field.name === selection.fieldName
        );
        assert(
          fields.length === 1 && fields[0]!.type === 'text',
          'Select one original text column by its exact name.'
        );
        if (!selection.recordPaths) {
          const entries = db
            .prepare(
              `
            SELECT path, id, source_id, json_extract(attrs,'$.name') AS name FROM nodes
            WHERE created=1 AND parent_id=? AND path>? AND json_extract(attrs,'$.type')='record'
            ORDER BY path LIMIT 201
          `
            )
            .all(database.id, selection.afterRecordPath ?? '');
          const choices = entries.slice(0, 200);
          return {
            schemaVersion: 1,
            status: 'candidate-list',
            choices,
            nextAfterRecordPath:
              entries.length > choices.length
                ? choices.at(-1)?.path
                : undefined,
          } as const;
        }
        const recordIds = selection.recordPaths.map((path) => {
          const saved = applied(path);
          const attrs = attributes(saved);
          assert(
            attrs.type === 'record' &&
              attrs.databaseId === database.id &&
              saved.parent_id === database.id,
            'Every selected record must belong to the original database.'
          );
          return saved.id;
        });
        return wrap(
          {
            kind: selection.kind,
            databaseId: database.id,
            sourceFieldId: fields[0]!.id,
            fieldType: selection.fieldType,
            multiSelectFormat: selection.multiSelectFormat,
            recordIds,
          },
          {
            reportedTextFallback: (summary.fieldFallbacks ?? []).some(
              (field) =>
                field.path === selection.databasePath &&
                field.name === selection.fieldName
            ),
          }
        );
      }
    }
  } finally {
    db.close();
  }
}

/** What a later plan of the same ZIP made of one entry. */
async function readProposed(
  originalOutput: string,
  proposedOutput: string,
  binding: Binding,
  path: string
) {
  const original = await realpath(join(originalOutput, 'migration.sqlite'));
  const checkpoint = await realpath(join(proposedOutput, 'migration.sqlite'));
  assert.notEqual(original, checkpoint, 'Use a separately planned copy.');
  const db = new DatabaseSync(checkpoint, { readOnly: true });
  try {
    db.exec('BEGIN');
    verifyBinding(db, binding, true);
    const row = db
      .prepare(
        `SELECT node.attrs, parent.path parentPath FROM nodes node
           LEFT JOIN nodes parent ON parent.id=node.parent_id WHERE node.path=?`
      )
      .get(path);
    return (
      row && {
        type: attributes(row as unknown as PlannedNode).type,
        parentPath:
          row.parentPath === null ? undefined : String(row.parentPath),
      }
    );
  } finally {
    db.close();
  }
}

function verifyBindings(
  original: DatabaseSync,
  proposed: DatabaseSync,
  binding: Binding
) {
  verifyBinding(original, binding);
  verifyBinding(proposed, binding, true);
}

function verifyBinding(db: DatabaseSync, binding: Binding, proposed = false) {
  requireCheckedZip(db);
  requireCompletedPlan(db);
  requireVerifiedZipChecks(db);
  const saved = meta<Binding>(db, 'binding');
  assert(
    saved?.sha256 && saved.sha256 === binding.sha256,
    'ZIP fingerprints differ.'
  );
  const pinned = meta<Target>(db, 'destination');
  if (!pinned && portablePlan(db)) {
    assert(
      proposed && !hasMigrationWrites(db),
      'The original plan has not been applied.'
    );
    return;
  }
  assert.deepEqual(
    pinned ?? saved.selection.target,
    binding.selection.target,
    'Migration destinations differ.'
  );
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
