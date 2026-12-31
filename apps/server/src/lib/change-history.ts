import { sql, type Kysely, type Transaction } from 'kysely';

import {
  compareString,
  getNodeModel,
  readCellAsNow,
  type DocumentContent,
  type FieldAttributes,
  type FieldValue,
  type HistoryBodyChange,
  type HistoryBodyRange,
  type HistoryCell,
  type HistoryEntry,
  type HistoryResponse,
  type PageAttributes,
  type RecordAttributes,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { withBodyRead } from '@colanode/server/lib/body-reads';
import {
  compareDocumentBodies,
  restoreBlocks,
} from '@colanode/server/lib/body-restore';
import { chatPolicyAllowsNode } from '@colanode/server/lib/chat-policy';
import { documentHistoryCutoff } from '@colanode/server/lib/document-history-retention';
import { persistDocumentUpdate } from '@colanode/server/lib/documents';
import { eventBus } from '@colanode/server/lib/event-bus';
import { createLogger } from '@colanode/server/lib/logger';
import { fetchNodeTree, mapNode } from '@colanode/server/lib/nodes';
import type { WorkspaceContext } from '@colanode/server/types/api';

const logger = createLogger('server:lib:change-history');
const pageSize = 50;
const groupWindow = 5 * 60_000;
/** How far the clock of a device may be off, where no revision tells. */
const clockSlack = 60_000;
const restoreAttempts = 10;

type Db = Kysely<DatabaseSchema>;
type Fields = Record<string, FieldValue>;
type Attributes = Partial<PageAttributes> | Partial<RecordAttributes>;

/**
 * The page or row, for somebody who can edit it. Everybody else gets nothing,
 * the same as for something that is not there.
 */
const readEditable = async (
  db: Db,
  workspace: WorkspaceContext,
  nodeId: string
) => {
  const policy = await db
    .selectNoFrom(chatPolicyAllowsNode(nodeId, workspace.id).as('allowed'))
    .executeTakeFirstOrThrow();
  if (!policy.allowed) return null;

  const tree = await fetchNodeTree(nodeId, db);
  const row = tree.at(-1);
  if (row?.workspace_id !== workspace.id) return null;
  const nodes = tree.map(mapNode);
  const node = nodes.at(-1);
  if (
    !node ||
    (node.type !== 'page' && node.type !== 'record') ||
    !getNodeModel(node.type).canUpdateDocument({
      node,
      tree: nodes,
      user: { ...workspace.user, workspaceId: workspace.id },
    })
  )
    return null;

  const parent =
    node.type === 'record'
      ? nodes.find(({ id }) => id === node.databaseId)
      : undefined;
  return {
    node,
    rootId: row.root_id,
    fields: parent?.type === 'database' ? Object.values(parent.fields) : [],
  };
};

type Update = {
  revision: string;
  data: Uint8Array;
  created_at: Date;
  created_by: string;
};

const revisionKey = (revision: string) => String(revision).padStart(19, '0');
const entryId = (at: Date, kind: string, revision: string) =>
  `${at.toISOString()}.${kind}.${revisionKey(revision)}`;

const cellKey = (cell: HistoryCell) =>
  JSON.stringify(
    Object.entries(cell).map(([id, { type, value }]) => [id, type, value])
  );

type Group = {
  start: number;
  at: Date;
  by: string;
  revision: string;
  before: HistoryCell | string;
  after: HistoryCell | string;
};

/**
 * What changed in the title and the values, from the updates every edit
 * leaves. Updates from before `cutoff` only say what there was: merging gives
 * them a later revision, so they do not come in order.
 */
export const readValueChanges = (
  updates: Update[],
  fields: FieldAttributes[],
  cutoff: Date
): HistoryEntry[] => {
  const doc = new YDoc();
  const old = updates.filter((update) => update.created_at <= cutoff);
  const recent = updates
    .filter((update) => update.created_at > cutoff)
    .sort((a, b) =>
      compareString(revisionKey(a.revision), revisionKey(b.revision))
    );
  for (const { data } of old) doc.applyUpdate(data);

  // Files have no value a cell could show.
  const columns = fields.filter(({ type }) => type !== 'file');
  const groups = new Map<string, Group[]>();
  const add = (
    key: string,
    update: Update,
    before: Group['before'],
    after: Group['after']
  ) => {
    const asKey = (value: Group['before']) =>
      typeof value === 'string' ? value : cellKey(value);
    const known = groups.get(key) ?? [];
    groups.set(key, known);
    const last = known.at(-1);
    const isSame =
      last &&
      last.by === update.created_by &&
      Math.abs(update.created_at.getTime() - last.start) <= groupWindow &&
      // Going back is always an entry of its own. What it took away would
      // otherwise be nowhere in the list.
      !known.some((group) => asKey(group.before) === asKey(after));
    if (isSame)
      Object.assign(last, {
        at: update.created_at,
        revision: update.revision,
        after,
      });
    else
      known.push({
        start: update.created_at.getTime(),
        at: update.created_at,
        by: update.created_by,
        revision: update.revision,
        before,
        after,
      });
  };

  let before = doc.getObject<Attributes>();
  let previous: Update | undefined;
  for (const update of recent) {
    doc.applyUpdate(update.data);
    const after = doc.getObject<Attributes>();
    // The first one makes the page or row.
    if (before.type && after.type) {
      const [from, to] = [before.name ?? '', after.name ?? ''];
      if (from !== to) add('name', update, from, to);
      if (before.type === 'record' && after.type === 'record') {
        // A change of a column's type writes with the time and the person of
        // the edit before it.
        const converts =
          previous?.created_by === update.created_by &&
          previous.created_at.getTime() === update.created_at.getTime();
        const old: Fields = before.fields ?? {};
        const now: Fields = after.fields ?? {};
        for (const field of columns) {
          const cell = readCellAsNow(now, field);
          const earlier = readCellAsNow(old, field);
          if (cellKey(earlier) === cellKey(cell)) continue;
          if (converts && !old[field.id] && now[field.id]) continue;
          add(field.id, update, earlier, cell);
        }
      }
    }
    before = after;
    previous = update;
  }

  return [...groups].flatMap(([key, entries]) =>
    entries.map((group): HistoryEntry => {
      const base = {
        id: entryId(group.at, key, group.revision),
        at: group.at.toISOString(),
        userIds: [group.by],
      };
      return typeof group.before === 'string'
        ? {
            ...base,
            kind: 'name',
            before: group.before,
            after: group.after as string,
          }
        : {
            ...base,
            kind: 'field',
            fieldId: key,
            before: group.before,
            after: group.after as HistoryCell,
          };
    })
  );
};

type BodyEntry = Extract<HistoryEntry, { kind: 'body' }>;

/** One entry for each stored copy of the body, without what it changed. */
const readBodyEntries = async (
  db: Db,
  documentId: string,
  cutoff: Date
): Promise<BodyEntry[]> => {
  const document = await db
    .selectFrom('documents')
    .select('revision')
    .where('id', '=', documentId)
    .executeTakeFirst();
  if (!document) return [];
  const copies = await db
    .selectFrom('document_history')
    .select(['revision', 'captured_at'])
    .where('document_id', '=', documentId)
    .where('captured_at', '>', documentHistoryCutoff)
    .orderBy('revision', 'asc')
    .execute();
  if (!copies.length) return [];
  const updates = await db
    .selectFrom('document_updates')
    .select(['revision', 'created_at', 'created_by'])
    .where('document_id', '=', documentId)
    .orderBy('revision', 'asc')
    .execute();
  const known = new Set(updates.map(({ revision }) => String(revision)));
  const recent = updates.filter((update) => update.created_at > cutoff);

  return copies.map(({ revision, captured_at }, index) => {
    const next = copies[index + 1];
    const from = String(revision);
    const to = String(next?.revision ?? document.revision);
    // Moving to another Space renumbers the updates. Copies from before this
    // was carried over to them can only be told apart by their times.
    const within =
      known.has(from) || (known.has(to) && !copies[index - 1])
        ? (update: (typeof recent)[number]) =>
            BigInt(update.revision) > BigInt(from) &&
            (!next || BigInt(update.revision) <= BigInt(to))
        : (update: (typeof recent)[number]) => {
            const time = update.created_at.getTime() + clockSlack;
            return (
              time >= captured_at.getTime() &&
              (!next || time < next.captured_at.getTime())
            );
          };
    const edits = recent.filter(within);
    const at = edits.reduce(
      (latest, { created_at }) => (created_at > latest ? created_at : latest),
      edits[0]?.created_at ?? captured_at
    );
    return {
      id: entryId(at, 'body', from),
      at: at.toISOString(),
      userIds: [...new Set(edits.map((update) => update.created_by))],
      kind: 'body',
      range: { from, to },
      changes: 0,
    };
  });
};

/** The body as it was at a revision, or null when that cannot be told. */
const readBodyAt = async (
  db: Db,
  documentId: string,
  revision: string
): Promise<DocumentContent | null> => {
  const copy =
    (await db
      .selectFrom('document_history')
      .select('content')
      .where('document_id', '=', documentId)
      .where('revision', '=', revision)
      .where('captured_at', '>', documentHistoryCutoff)
      .executeTakeFirst()) ??
    (await db
      .selectFrom('documents')
      .select('content')
      .where('id', '=', documentId)
      .where('revision', '=', revision)
      .executeTakeFirst());
  if (copy) return copy.content;

  // Written on since the list was read, and not copied yet.
  const cutoff = await readCutoff(db);
  const updates = await db
    .selectFrom('document_updates')
    .select(['revision', 'data', 'created_at'])
    .where('document_id', '=', documentId)
    .execute();
  if (!updates.some((update) => String(update.revision) === revision))
    return null;
  const doc = new YDoc(
    updates
      .filter(
        (update) =>
          BigInt(update.revision) <= BigInt(revision) ||
          update.created_at <= cutoff
      )
      .map(({ data }) => data),
    documentId
  );
  return doc.getObject<DocumentContent>();
};

const readCutoff = async (db: Db) =>
  (
    await db
      .selectNoFrom(documentHistoryCutoff.as('cutoff'))
      .executeTakeFirstOrThrow()
  ).cutoff;

export const readChangeHistory = (
  workspace: WorkspaceContext,
  nodeId: string,
  before?: string
): Promise<HistoryResponse | null> =>
  withBodyRead(async (trx) => {
    const editable = await readEditable(trx, workspace, nodeId);
    if (!editable) return null;
    const cutoff = await readCutoff(trx);
    const updates = await trx
      .selectFrom('node_updates')
      .select(['revision', 'data', 'created_at', 'created_by'])
      .where('node_id', '=', nodeId)
      .execute();
    const all = [
      ...readValueChanges(updates, editable.fields, cutoff),
      ...(await readBodyEntries(trx, nodeId, cutoff)),
    ]
      .filter((entry) => !before || entry.id < before)
      .sort((a, b) => compareString(b.id, a.id));
    const page = all.slice(0, pageSize);

    const entries: HistoryEntry[] = [];
    // The body after one entry is the one before the next newer one.
    let newer: { revision: string; content: DocumentContent | null } | null =
      null;
    const readOnce = async (revision: string) => {
      if (newer?.revision !== revision)
        newer = {
          revision,
          content: await readBodyAt(trx, nodeId, revision),
        };
      return newer.content;
    };
    for (const entry of page) {
      if (entry.kind !== 'body') {
        entries.push(entry);
        continue;
      }
      const after = await readOnce(entry.range.to);
      const earlier = await readOnce(entry.range.from);
      const changes =
        earlier && after ? compareDocumentBodies(earlier, after).length : 0;
      if (changes) entries.push({ ...entry, changes });
    }
    return {
      entries,
      nextCursor: all.length > page.length ? page.at(-1)!.id : null,
    };
  });

export const readBodyChanges = (
  workspace: WorkspaceContext,
  nodeId: string,
  range: HistoryBodyRange
): Promise<HistoryBodyChange[] | null> =>
  withBodyRead(async (trx) => {
    if (!(await readEditable(trx, workspace, nodeId))) return null;
    const before = await readBodyAt(trx, nodeId, range.from);
    const after = await readBodyAt(trx, nodeId, range.to);
    return before && after ? compareDocumentBodies(before, after) : null;
  });

/**
 * Puts back the blocks one entry changed, as an edit of the person who asks.
 * What others write meanwhile stays: the body is read again when it is not
 * the one this was worked out from any more.
 */
export const restoreBodyChanges = async (
  workspace: WorkspaceContext,
  nodeId: string,
  range: HistoryBodyRange
): Promise<'restored' | 'locked' | null> => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const result = await database
        .transaction()
        .execute((trx) => tryRestore(trx, workspace, nodeId, range));
      if (!result) return null;
      if (result === 'locked') return result;
      if (result.rootId) {
        const event = { documentId: nodeId, workspaceId: workspace.id };
        eventBus.publish({ type: 'document.updated', ...event });
        eventBus.publish({
          type: 'document.update.created',
          rootId: result.rootId,
          ...event,
        });
      }
      return 'restored';
    } catch (error) {
      if (attempt >= restoreAttempts) throw error;
      logger.debug(error, 'The body changed while it was restored');
    }
  }
};

const tryRestore = async (
  trx: Transaction<DatabaseSchema>,
  workspace: WorkspaceContext,
  nodeId: string,
  range: HistoryBodyRange
) => {
  const editable = await readEditable(trx, workspace, nodeId);
  if (!editable) return null;
  const { node, rootId } = editable;
  if (node.type === 'page' && node.locked) return 'locked';
  const document = await trx
    .selectFrom('documents')
    .select('revision')
    .where('id', '=', nodeId)
    .where('workspace_id', '=', workspace.id)
    .executeTakeFirst();
  const before = await readBodyAt(trx, nodeId, range.from);
  const after = await readBodyAt(trx, nodeId, range.to);
  const schema = getNodeModel(node.type).documentSchema;
  if (!document || !before || !after || !schema) return null;

  const updates = await trx
    .selectFrom('document_updates')
    .select('data')
    .where('document_id', '=', nodeId)
    .execute();
  const doc = new YDoc(
    updates.map(({ data }) => data),
    nodeId
  );
  const current = doc.getObject<DocumentContent>();
  const update = doc.update(schema, {
    ...current,
    blocks: restoreBlocks(nodeId, current.blocks, before.blocks, after.blocks),
  });
  if (!update) return { rootId: null };

  // A copy is otherwise only kept every five minutes, and what this takes
  // away has to be there to go back to.
  await sql`
    insert into document_history (document_id, revision, captured_at, content)
    select id, revision, statement_timestamp(), content from documents
    where id = ${nodeId} and revision = ${document.revision}
    on conflict do nothing
  `.execute(trx);
  await persistDocumentUpdate(
    trx,
    {
      documentId: nodeId,
      workspaceId: workspace.id,
      userId: workspace.user.id,
      expectedRevision: document.revision,
      rootId,
    },
    update,
    doc.getObject<DocumentContent>()
  );
  return { rootId };
};
