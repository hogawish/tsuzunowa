import { sql, type Kysely, type Transaction } from 'kysely';

import {
  compareString,
  getNodeModel,
  previousFieldIds,
  previousFields,
  readCellAsNow,
  type DocumentContent,
  type FieldAttributes,
  type FieldValue,
  type HistoryBodyChange,
  type HistoryBodyRange,
  type HistoryCell,
  type HistoryEntry,
  type HistoryLostRange,
  type HistoryResponse,
  type PageAttributes,
  type RecordAttributes,
} from '@colanode/core';
import { YDoc, type LostPart, type LostView } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { withBodyRead } from '@colanode/server/lib/body-reads';
import {
  compareDocumentBodies,
  restoreBlocks,
} from '@colanode/server/lib/body-restore';
import { chatPolicyAllowsNode } from '@colanode/server/lib/chat-policy';
import {
  documentHistoryCutoff,
  updateReceivedAt,
} from '@colanode/server/lib/document-history-retention';
import { persistDocumentUpdate } from '@colanode/server/lib/documents';
import { eventBus } from '@colanode/server/lib/event-bus';
import { createLogger } from '@colanode/server/lib/logger';
import {
  describeLostBody,
  groupWindow,
  hiddenText,
  readLostBody,
  restoreLostBody,
  StoredHistory,
  textLength,
  type LostGroup,
  type StoredUpdate,
} from '@colanode/server/lib/lost-edits';
import { fetchNodeTree, mapNode } from '@colanode/server/lib/nodes';
import type { WorkspaceContext } from '@colanode/server/types/api';

const logger = createLogger('server:lib:change-history');
const pageSize = 50;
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
  /** Which updates this is about. */
  updates: Set<number>;
};

const asKey = (value: HistoryCell | string) =>
  typeof value === 'string' ? value : cellKey(value);

/** Files have no value a cell could show. */
const shownFields = (fields: FieldAttributes[]) =>
  fields.filter(({ type }) => type !== 'file');

/**
 * What changed in the title and the values, from the updates every edit
 * leaves.
 */
const readValueChanges = (
  { updates, start }: StoredHistory,
  fields: FieldAttributes[]
) => {
  const doc = new YDoc();
  for (const { data } of updates.slice(0, start)) doc.applyUpdate(data);

  const columns = shownFields(fields);
  const groups = new Map<string, Group[]>();
  const add = (
    key: string,
    index: number,
    before: Group['before'],
    after: Group['after']
  ) => {
    const update = updates[index]!;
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
    if (isSame) {
      last.updates.add(index);
      Object.assign(last, {
        at: update.created_at,
        revision: update.revision,
        after,
      });
    } else
      known.push({
        start: update.created_at.getTime(),
        at: update.created_at,
        by: update.created_by,
        revision: update.revision,
        before,
        after,
        updates: new Set([index]),
      });
  };

  let before = doc.getObject<Attributes>();
  let previous: StoredUpdate | undefined;
  for (let index = start; index < updates.length; index += 1) {
    const update = updates[index]!;
    doc.applyUpdate(update.data);
    const after = doc.getObject<Attributes>();
    // The first one makes the page or row.
    if (before.type && after.type) {
      const [from, to] = [before.name ?? '', after.name ?? ''];
      if (from !== to) add('name', index, from, to);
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
          add(field.id, index, earlier, cell);
        }
      }
    }
    before = after;
    previous = update;
  }

  const entries = [...groups].flatMap(([key, entries]) =>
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
  return {
    entries,
    now: before,
    /** Whether an entry ends with this value and is about this update. */
    shows: (key: string, index: number, value: Group['after']) =>
      !!groups
        .get(key)
        ?.some(
          (group) =>
            group.updates.has(index) && asKey(group.after) === asKey(value)
        ),
  };
};

/** The name or the columns a lost edit was about, by their names of today. */
const lostKeys = (fields: FieldAttributes[]) => {
  const known = new Map([['name', 'name']]);
  for (const field of shownFields(fields))
    for (const id of [field.id, ...previousFieldIds(field)])
      known.set(id, field.id);
  return ({ keys }: { keys: Set<string | null> }) =>
    new Set(
      [...keys].flatMap((key) =>
        key === null ? [null] : (known.get(key) ?? [])
      )
    );
};

const isMany = ({ type }: FieldAttributes) =>
  type === 'multi_select' || type === 'relation' || type === 'collaborator';

/** The value an edit brought, where only the edit itself tells of it. */
const readPart = (
  parts: LostPart[],
  field: FieldAttributes,
  now: Fields
): HistoryCell => {
  for (const version of [field, ...previousFields(field).reverse()]) {
    const part = parts.find(({ key }) => key === version.id);
    if (!part) continue;
    // A cell is stored as one value under the column. Its type and what it
    // holds can also be stored one by one.
    const cell = part.values[version.id]?.at(-1);
    if (cell && typeof cell === 'object' && 'value' in cell)
      return readCellAsNow({ [version.id]: cell as FieldValue }, field);
    const { type: types, value: values = [] } = part.values;
    const type = types?.at(-1) ?? now[version.id]?.type;
    if (part.text) return { [version.id]: { type: 'text', value: part.text } };
    if (values.length === 0) continue;
    const value =
      type === 'string_array' || isMany(version)
        ? { type: 'string_array', value: values }
        : { type: type ?? typeof values.at(-1), value: values.at(-1) };
    return { [version.id]: value as FieldValue };
  }
  return {};
};

/** What can be read of a value when its column is not known. */
const readable = (value: unknown): string => {
  if (Array.isArray(value)) return value.map(readable).join(', ');
  if (value !== null && typeof value === 'object')
    return 'value' in value ? readable(value.value) : '';
  return value === null || value === undefined ? '' : String(value);
};

const readLostValues = (
  { key, last }: LostGroup,
  views: LostView<Attributes>[],
  history: StoredHistory,
  fields: FieldAttributes[],
  { now, shows }: ReturnType<typeof readValueChanges>
): HistoryEntry[] => {
  const field = fields.find(({ id }) => id === key);
  const versions = field
    ? [field.id, ...previousFieldIds(field).reverse()]
    : [];
  const read = (attributes: Attributes, newer: string[] = []) => {
    if (!field) return attributes.name ?? '';
    const values = {
      ...((attributes.type === 'record' && attributes.fields) || {}),
    };
    for (const id of newer) delete values[id];
    return readCellAsNow(values, field);
  };

  return views.flatMap(({ edit, states, parts }, at): HistoryEntry[] => {
    const update = history.updates[edit.update]!;
    const id = entryId(last.created_at, `lost-${key ?? ''}`, last.revision);
    const base = {
      id: at ? `${id}.${at}` : id,
      at: update.created_at.toISOString(),
      userIds: [update.created_by],
    };
    const nameless = (part?: LostPart) =>
      part?.text ||
      Object.entries(part?.values ?? {})
        .flatMap(([name, values]) =>
          name === 'type' ? [] : values.map(readable).filter(Boolean)
        )
        .join(', ');
    if (key === null) {
      const text = nameless(parts.find((part) => part.key === null));
      return text ? [{ ...base, kind: 'lost-text', text }] : [];
    }

    // Who wrote before the type of the column changed did not see the value it
    // was changed to, which would hide theirs here.
    const written = versions.findIndex((version) =>
      parts.some((part) => part.key === version)
    );
    const newer = versions.slice(0, Math.max(0, written));
    const before = states && read(states.before, newer);
    const after = states
      ? read(states.written, newer)
      : field
        ? readPart(parts, field, (now.type === 'record' && now.fields) || {})
        : nameless(parts.find((part) => part.key === key));
    const isEmpty = !after || asKey(after) === asKey({});
    if (
      isEmpty ||
      (before !== null && asKey(before) === asKey(after)) ||
      asKey(read(now)) === asKey(after) ||
      shows(key, edit.update, after)
    )
      return [];
    return typeof after === 'string'
      ? [{ ...base, kind: 'lost-name', before: before as string | null, after }]
      : [
          {
            ...base,
            kind: 'lost-field',
            fieldId: key,
            before: before as HistoryCell | null,
            after,
          },
        ];
  });
};

type BodyEntry = Extract<HistoryEntry, { kind: 'body' }>;
/** With the places of its edits among the updates. */
type StoredBodyEntry = { entry: BodyEntry; edits: number[] };

const describeEdits = (
  { updates }: StoredHistory,
  edits: number[],
  from: string,
  otherwise: Date
) => {
  const made = edits.map((index) => updates[index]!);
  const at = made.reduce(
    (latest, { created_at }) => (created_at > latest ? created_at : latest),
    made[0]?.created_at ?? otherwise
  );
  return {
    id: entryId(at, 'body', from),
    at: at.toISOString(),
    userIds: [...new Set(made.map((update) => update.created_by))],
  };
};

/** One entry for each stored copy of the body, without what it changed. */
const readBodyEntries = async (
  db: Db,
  documentId: string,
  history: StoredHistory
): Promise<StoredBodyEntry[]> => {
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
  const { updates, start } = history;
  const known = new Set(updates.map(({ revision }) => String(revision)));

  return copies.map(({ revision, captured_at }, index) => {
    const next = copies[index + 1];
    const from = String(revision);
    const to = String(next?.revision ?? document.revision);
    // Moving to another Space renumbers the updates. Copies from before this
    // was carried over to them can only be told apart by their times.
    const within =
      known.has(from) || (known.has(to) && !copies[index - 1])
        ? (update: StoredUpdate) =>
            BigInt(update.revision) > BigInt(from) &&
            (!next || BigInt(update.revision) <= BigInt(to))
        : (update: StoredUpdate) => {
            const time = update.created_at.getTime() + clockSlack;
            return (
              time >= captured_at.getTime() &&
              (!next || time < next.captured_at.getTime())
            );
          };
    const edits = updates.flatMap((update, at) =>
      at >= start && within(update) ? [at] : []
    );
    return {
      edits,
      entry: {
        ...describeEdits(history, edits, from, captured_at),
        kind: 'body',
        range: { from, to },
        changes: 0,
      },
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
    .select(['revision', 'data', updateReceivedAt.as('received_at')])
    .where('document_id', '=', documentId)
    .execute();
  if (!updates.some((update) => String(update.revision) === revision))
    return null;
  const doc = new YDoc(
    updates
      .filter(
        (update) =>
          BigInt(update.revision) <= BigInt(revision) ||
          update.received_at <= cutoff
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

/** So much text between the two ends of an entry is worth an entry. */
const hiddenLength = 200;
const hiddenShare = 0.2;

/**
 * The body entries of a page of the list. One is told in two when something
 * was written and taken away again between its ends, and opening it would not
 * show that there was any.
 */
const readBodyPage = async (
  db: Db,
  nodeId: string,
  stored: StoredBodyEntry[],
  history: StoredHistory
): Promise<HistoryEntry[]> => {
  // The body after one entry is the one before the next newer one.
  let newer: { revision: string; content: DocumentContent | null } | null =
    null;
  const readOnce = async (revision: string) => {
    if (newer?.revision !== revision)
      newer = { revision, content: await readBodyAt(db, nodeId, revision) };
    return newer.content;
  };
  type Hidden = { at: number; length: number; was: DocumentContent };
  type Open = StoredBodyEntry & {
    before: DocumentContent;
    after: DocumentContent;
    points: Set<number>;
    hidden?: Hidden;
  };
  const entries: HistoryEntry[] = [];
  const open: Open[] = [];
  const removals = new Set(
    stored.length ? (await history.readLog()).removals : []
  );
  for (const { entry, edits } of stored) {
    const after = await readOnce(entry.range.to);
    const before = await readOnce(entry.range.from);
    if (!before || !after) continue;
    const isEmptied = textLength(after.blocks ?? {}) === 0;
    // Before the first one there is what the entry begins with.
    const points = edits
      .slice(1)
      .filter((index) => isEmptied || removals.has(index));
    if (points.length) {
      open.push({ entry, edits, before, after, points: new Set(points) });
      continue;
    }
    const changes = compareDocumentBodies(before, after).length;
    if (changes) entries.push({ ...entry, changes });
  }

  await history.replay<DocumentContent>(
    open.flatMap(({ points }) => [...points]),
    (at, was) => {
      for (const one of open) {
        if (!one.points.has(at)) continue;
        const blocks = was.blocks ?? {};
        const after = one.after.blocks ?? {};
        const length = hiddenText(blocks, one.before.blocks ?? {}, after);
        const isMuch =
          length >= hiddenLength && length >= textLength(blocks) * hiddenShare;
        if (
          length > (one.hidden?.length ?? 0) &&
          (isMuch || textLength(after) === 0)
        )
          one.hidden = { at, length, was };
      }
    }
  );
  for (const { entry, edits, before, after, hidden } of open) {
    const { from, to } = entry.range;
    if (!hidden) {
      const changes = compareDocumentBodies(before, after).length;
      if (changes) entries.push({ ...entry, changes });
      continue;
    }
    const middle = String(history.updates[hidden.at - 1]!.revision);
    const otherwise = new Date(entry.at);
    entries.push(
      {
        ...describeEdits(
          history,
          edits.filter((index) => index >= hidden.at),
          middle,
          otherwise
        ),
        kind: 'body',
        range: { from: middle, to },
        changes: compareDocumentBodies(hidden.was, after).length,
      },
      {
        ...describeEdits(
          history,
          edits.filter((index) => index < hidden.at),
          from,
          otherwise
        ),
        kind: 'body',
        range: { from, to: middle },
        changes: compareDocumentBodies(before, hidden.was).length,
      }
    );
  }
  return entries;
};

export const readChangeHistory = (
  workspace: WorkspaceContext,
  nodeId: string,
  before?: string
): Promise<HistoryResponse | null> =>
  withBodyRead(async (trx) => {
    const editable = await readEditable(trx, workspace, nodeId);
    if (!editable) return null;
    const { fields } = editable;
    const cutoff = await readCutoff(trx);
    const values = await StoredHistory.read(trx, 'node', nodeId, cutoff);
    const body = await StoredHistory.read(trx, 'document', nodeId, cutoff);
    const changes = readValueChanges(values, fields);
    const lostId = ({ key, last }: LostGroup, kind: string) =>
      entryId(last.created_at, `${kind}-${key ?? ''}`, last.revision);

    const all = [
      ...changes.entries.map((value) => ({ id: value.id, value })),
      ...(await readBodyEntries(trx, nodeId, body)).map((stored) => ({
        id: stored.entry.id,
        stored,
      })),
      ...(await values.lostGroups(lostKeys(fields))).map((lostValue) => ({
        id: lostId(lostValue, 'lost'),
        lostValue,
      })),
      ...(await body.lostGroups()).map((lostBody) => ({
        id: lostId(lostBody, 'lostbody'),
        lostBody,
      })),
    ]
      .filter(({ id }) => !before || id < before)
      .sort((a, b) => compareString(b.id, a.id));
    const page = all.slice(0, pageSize);

    const entries: HistoryEntry[] = page.flatMap((row) =>
      'value' in row ? [row.value] : []
    );
    entries.push(
      ...(await readBodyPage(
        trx,
        nodeId,
        page.flatMap((row) => ('stored' in row ? [row.stored] : [])),
        body
      ))
    );

    const lostValues = page.flatMap((row) =>
      'lostValue' in row ? [row.lostValue] : []
    );
    const views = await values.readLost<Attributes>(
      lostValues.map(({ edits }) => edits)
    );
    for (const [at, group] of lostValues.entries())
      entries.push(
        ...readLostValues(group, views[at]!, values, fields, changes)
      );

    const lostBodies = page.flatMap((row) =>
      'lostBody' in row ? [row.lostBody] : []
    );
    if (lostBodies.length) {
      const now = readBlocks(body);
      const views = await body.readLost<DocumentContent>(
        lostBodies.map(({ edits }) => edits)
      );
      for (const [at, group] of lostBodies.entries()) {
        const { edits, last } = group;
        const lost = describeLostBody(readLostBody(views[at]!, now));
        if (lost.length)
          entries.push({
            id: lostId(group, 'lostbody'),
            at: last.created_at.toISOString(),
            userIds: [last.created_by],
            kind: 'lost-body',
            range: {
              lostFrom: body.updates[edits[0]!.update]!.id,
              lostTo: last.id,
            },
            changes: lost.length,
          });
      }
    }
    return {
      entries: entries.sort((a, b) => compareString(b.id, a.id)),
      nextCursor: all.length > page.length ? page.at(-1)!.id : null,
    };
  });

const readBlocks = ({ updates, bodyId }: StoredHistory) =>
  new YDoc(
    updates.map(({ data }) => data),
    bodyId
  ).getObject<DocumentContent>().blocks ?? {};

/** What the lost edits of one entry wrote, or null when none is lost now. */
const readLostRange = async (
  db: Db,
  nodeId: string,
  { lostFrom, lostTo }: HistoryLostRange
) => {
  const cutoff = await readCutoff(db);
  const history = await StoredHistory.read(db, 'document', nodeId, cutoff);
  const edits = await history.lostBetween(lostFrom, lostTo);
  if (!edits.length) return null;
  const [views] = await history.readLost<DocumentContent>([edits]);
  return readLostBody(views!, readBlocks(history));
};

export const readBodyChanges = (
  workspace: WorkspaceContext,
  nodeId: string,
  range: HistoryBodyRange | HistoryLostRange
): Promise<HistoryBodyChange[] | null> =>
  withBodyRead(async (trx) => {
    if (!(await readEditable(trx, workspace, nodeId))) return null;
    if ('lostFrom' in range) {
      const lost = await readLostRange(trx, nodeId, range);
      return lost && describeLostBody(lost);
    }
    const before = await readBodyAt(trx, nodeId, range.from);
    const after = await readBodyAt(trx, nodeId, range.to);
    return before && after ? compareDocumentBodies(before, after) : null;
  });

/**
 * Puts back the blocks one entry changed or lost, as an edit of the person who asks.
 * What others write meanwhile stays: the body is read again when it is not
 * the one this was worked out from any more.
 */
export const restoreBodyChanges = async (
  workspace: WorkspaceContext,
  nodeId: string,
  range: HistoryBodyRange | HistoryLostRange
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

type Blocks = DocumentContent['blocks'];

const planRestore = async (
  db: Db,
  nodeId: string,
  range: HistoryBodyRange | HistoryLostRange
): Promise<((now: Blocks) => Blocks) | null> => {
  if ('lostFrom' in range) {
    const lost = await readLostRange(db, nodeId, range);
    return lost && ((now) => restoreLostBody(nodeId, now, lost));
  }
  const before = await readBodyAt(db, nodeId, range.from);
  const after = await readBodyAt(db, nodeId, range.to);
  return before && after
    ? (now) => restoreBlocks(nodeId, now, before.blocks, after.blocks)
    : null;
};

const tryRestore = async (
  trx: Transaction<DatabaseSchema>,
  workspace: WorkspaceContext,
  nodeId: string,
  range: HistoryBodyRange | HistoryLostRange
) => {
  const editable = await readEditable(trx, workspace, nodeId);
  if (!editable) return null;
  const { node, rootId } = editable;
  if ((node.type === 'page' || node.type === 'record') && node.locked)
    return 'locked';
  const document = await trx
    .selectFrom('documents')
    .select('revision')
    .where('id', '=', nodeId)
    .where('workspace_id', '=', workspace.id)
    .executeTakeFirst();
  const putBack = await planRestore(trx, nodeId, range);
  const schema = getNodeModel(node.type).documentSchema;
  if (!document || !putBack || !schema) return null;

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
    blocks: putBack(current.blocks ?? {}),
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
