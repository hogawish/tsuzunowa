// Changes the type of a database column.
//
// The new values are written beside the old ones, under the ID the column is
// going to have, while everybody goes on using the old column. Only when every
// row has one is the column itself switched, in one transaction with the last
// rows and the views. Devices apply updates in the order of their revisions,
// so none of them sees the new column before its values, and a server that
// stops half way leaves the table as it was.
import { sql, type Kysely, type Transaction } from 'kysely';

import {
  AccountStatus,
  adaptViewToField,
  changeField,
  compareFormulas,
  convertRow,
  findFormulaReads,
  generateId,
  getNodeModel,
  getRollupSource,
  IdType,
  isConvertibleField,
  isFormula,
  maxConvertedOptions,
  OptionNames,
  planFieldChange,
  readFieldCell,
  replaceFieldReferences,
  UserStatus,
  WorkspaceStatus,
  type ConvertibleField,
  type ConvertibleFieldType,
  type DatabaseAttributes,
  type DatabaseNode,
  type DatabaseViewAttributes,
  type FieldChangeInput,
  type FieldChangePreview,
  type FieldChangeStatus,
  type FieldValue,
  type NodeAttributes,
  type RecordAttributes,
  type SelectOptionAttributes,
  type StoredResults,
  type WorkspaceRole,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import { redis } from '@colanode/server/data/redis';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { eventBus } from '@colanode/server/lib/event-bus';
import { getUserSpaceGroupRoles } from '@colanode/server/lib/groups';
import { createLogger } from '@colanode/server/lib/logger';
import {
  fetchNodeUpdates,
  waitForSpaceMoves,
} from '@colanode/server/lib/nodes';
import { enrichmentRecordScope } from '@colanode/server/lib/notion-enrichment-typed-copy';
import {
  NotionRepairError,
  readRepairNode,
  repairConflict,
  repairUnavailable,
  type RepairContext,
} from '@colanode/server/lib/notion-repair-context';
import { jobService } from '@colanode/server/services/job-service';

const logger = createLogger('server:lib:field-changes');

const readSize = 500;
const writeSize = 200;
// The server has one worker for every kind of job, so a long change gives way
// to the others between slices.
const sliceTime = 2_000;
// What may be left for the transaction that holds the Space still.
const tailSize = 200;
const maxPasses = 6;
const stalledAfter = 30_000;
const maxRetries = 5;
const keptFor = 24 * 60 * 60;

type State = {
  id: string;
  step: number;
  beat: number;
  retries: number;
  workspaceId: string;
  databaseId: string;
  userId: string;
  fieldId: string;
  type: ConvertibleFieldType;
  zone?: string;
  newId: string;
  /** The options the new column has so far. */
  options?: Record<string, SelectOptionAttributes>;
  /** The options the values were read with. */
  sourceOptions?: string;
  phase: 'running' | 'done' | 'failed' | 'cancelled';
  message?: string;
  pass: number;
  /** The last row read in this pass. */
  cursor: string;
  /** This pass reads the rows changed after this revision. */
  since: string;
  /** The revision when this pass began, where the next one takes over. */
  passStart: string;
  changed: number;
  processed: number;
  total: number;
  unconverted: number;
};

export type FieldChangeJob = {
  type: 'field.change';
  databaseId: string;
  id: string;
  step: number;
};

const stateKey = (databaseId: string) => `field-change:${databaseId}`;
const startKey = (databaseId: string) => `field-change-start:${databaseId}`;
const cancelKey = (id: string) => `field-change-cancel:${id}`;

const readState = async (databaseId: string): Promise<State | null> => {
  const saved = await redis.get(stateKey(databaseId));
  return saved ? (JSON.parse(saved) as State) : null;
};

const saveState = (state: State) =>
  redis.set(stateKey(state.databaseId), JSON.stringify(state), {
    EX: keptFor,
  });

const enqueue = (state: State, delay?: number) =>
  jobService.addJob(
    {
      type: 'field.change',
      databaseId: state.databaseId,
      id: state.id,
      step: state.step,
    },
    { removeOnFail: true, ...(delay ? { delay } : {}) }
  );

const readUser = async (
  db: Kysely<DatabaseSchema>,
  workspaceId: string,
  userId: string,
  lock: boolean
) => {
  const query = db
    .selectFrom('users')
    .innerJoin('accounts', 'accounts.id', 'users.account_id')
    .innerJoin('workspaces', 'workspaces.id', 'users.workspace_id')
    .select(['users.id', 'users.role', 'users.account_id'])
    .where('users.id', '=', userId)
    .where('users.workspace_id', '=', workspaceId)
    .where('users.status', '=', UserStatus.Active)
    .where('users.role', '!=', 'none')
    .where('accounts.status', '=', AccountStatus.Active)
    .where('workspaces.status', '=', WorkspaceStatus.Active);
  const member = await (
    lock ? query.forShare(['users', 'accounts', 'workspaces']) : query
  ).executeTakeFirst();
  if (!member) throw repairUnavailable();
  return {
    id: member.id,
    role: member.role as WorkspaceRole,
    accountId: member.account_id,
    workspaceId,
    groupRoles: await getUserSpaceGroupRoles(workspaceId, member.id, db, lock),
  };
};

/** The database, when this person may change its columns. */
const readDatabase = async (ctx: RepairContext, databaseId: string) => {
  const item = await readRepairNode(ctx, databaseId);
  const { node, nodes } = item;
  if (
    node.type !== 'database' ||
    !getNodeModel('database').canUpdateAttributes({
      user: ctx.user,
      tree: nodes,
      node,
      attributes: node,
    })
  )
    throw repairUnavailable();
  if (node.locked)
    throw repairConflict('This database is locked. Unlock it first.');
  return { ...item, node };
};

const readField = (node: DatabaseAttributes, fieldId: string) => {
  const field = node.fields[fieldId];
  if (!field) throw repairConflict('This column is no longer here.');
  if (!isConvertibleField(field))
    throw repairConflict('The type of this column cannot be changed.');
  return field;
};

const inTransaction = <T>(
  workspaceId: string,
  userId: string,
  lock: boolean,
  work: (ctx: RepairContext) => Promise<T>,
  before?: (trx: Transaction<DatabaseSchema>) => Promise<void>
) =>
  database
    .transaction()
    .setIsolationLevel('read committed')
    .execute(async (trx) => {
      await before?.(trx);
      const user = await readUser(trx, workspaceId, userId, lock);
      return work({ trx, user, lock });
    });

type Row = {
  id: string;
  revision: string;
  attributes: RecordAttributes;
};

const readRows = (
  db: Kysely<DatabaseSchema>,
  workspaceId: string,
  databaseId: string,
  options: { cursor?: string; since?: string; limit?: number }
): Promise<Row[]> => {
  let query = db
    .selectFrom('nodes')
    .select(['id', 'revision', 'attributes'])
    .where('workspace_id', '=', workspaceId)
    .where('type', '=', 'record')
    .where(enrichmentRecordScope(databaseId))
    .orderBy('id');
  if (options.cursor) query = query.where('id', '>', options.cursor);
  if (options.since) query = query.where('revision', '>', options.since);
  if (options.limit) query = query.limit(options.limit);
  return query.execute() as Promise<unknown> as Promise<Row[]>;
};

const countRows = async (workspaceId: string, databaseId: string) => {
  const { count } = await database
    .selectFrom('nodes')
    .select(({ fn }) => fn.countAll<string>().as('count'))
    .where('workspace_id', '=', workspaceId)
    .where('type', '=', 'record')
    .where(enrichmentRecordScope(databaseId))
    .executeTakeFirstOrThrow();
  return Number(count);
};

const readViews = (db: Kysely<DatabaseSchema>, databaseId: string) =>
  db
    .selectFrom('nodes')
    .selectAll()
    .where('parent_id', '=', databaseId)
    .where('type', '=', 'database_view')
    .orderBy('id')
    .execute();

/** Databases with a column, such as a rollup, that names this one. */
const readReferring = async (
  db: Kysely<DatabaseSchema>,
  workspaceId: string,
  fieldId: string
) => {
  const rows = await db
    .selectFrom('nodes')
    .selectAll()
    .where('workspace_id', '=', workspaceId)
    .where('type', '=', 'database')
    .where(sql<boolean>`strpos((attributes -> 'fields')::text, ${fieldId}) > 0`)
    .orderBy('id')
    .execute();
  return rows.flatMap((row) => {
    const { fields } = row.attributes as DatabaseAttributes;
    const next = replaceFieldReferences(fields, fieldId, '');
    const names = Object.keys(fields).filter((id) => next[id] !== fields[id]);
    return names.length ? [{ row, names }] : [];
  });
};

/** The new column as it is known so far. */
const planTarget = (
  from: ConvertibleField,
  plan: Pick<State, 'type' | 'newId' | 'zone' | 'options'>
) => {
  const to = planFieldChange(from, plan.type, plan.newId, plan.zone);
  if (to.type === 'select' || to.type === 'multi_select')
    to.options = { ...plan.options, ...to.options };
  return to;
};

const targetOptions = (to: ConvertibleField) =>
  'options' in to ? to.options : undefined;
const optionsKey = (field: ConvertibleField) =>
  JSON.stringify(targetOptions(field) ?? null);

const checkInput = (field: ConvertibleField, input: FieldChangeInput) => {
  if (field.type === input.type)
    throw repairConflict('The column already has this type.');
  if (!input.zone) return;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: input.zone });
  } catch {
    throw repairConflict('This time zone is not known.');
  }
};

export const previewFieldChange = async (
  workspaceId: string,
  userId: string,
  input: FieldChangeInput
): Promise<FieldChangePreview> => {
  const { from, to, views, rollups, formulas, stopped, notionSync } =
    await inTransaction(workspaceId, userId, false, async (ctx) => {
      const { node, row: databaseRow } = await readDatabase(
        ctx,
        input.databaseId
      );
      const from = readField(node, input.fieldId);
      checkInput(from, input);
      const to = planTarget(from, { ...input, newId: input.fieldId + '-new' });
      const views = (await readViews(ctx.trx, input.databaseId)).flatMap(
        (row) => {
          const view = row.attributes as DatabaseViewAttributes;
          const { lost } = adaptViewToField(view, {
            ...to,
            previous: to.previous?.slice(-1),
          });
          return lost.length ? [{ id: row.id, name: view.name, lost }] : [];
        }
      );
      const rollups: string[] = [];
      const stopped: string[] = [];
      if (to.type !== 'number')
        for (const { row, names } of await readReferring(
          ctx.trx,
          workspaceId,
          from.id
        )) {
          // Somebody else's database is not named to a person who cannot
          // open it.
          const seen = await readRepairNode(ctx, row.id).catch(() => null);
          if (!seen) continue;
          const { fields } = row.attributes as DatabaseAttributes;
          const lost = names.filter((id) => !isFormula(fields[id]));
          rollups.push(...lost.map((id) => fields[id]!.name));
          if (row.id === input.databaseId) continue;
          const summed = lost.filter((id) => {
            const field = fields[id]!;
            return (
              from.type === 'number' &&
              field.type === 'rollup' &&
              getRollupSource(field, fields)?.targetFieldId === from.id
            );
          });
          for (const [id, { all }] of findFormulaReads(fields))
            if (summed.some((read) => all.has(read)))
              stopped.push(fields[id]!.name);
        }
      const related = new Map<string, DatabaseNode>();
      for (const field of Object.values(node.fields)) {
        if (field.type !== 'relation' || !field.databaseId) continue;
        // A formula over rows this person cannot open is not told of either.
        const seen = await readRepairNode(ctx, field.databaseId).catch(
          () => null
        );
        if (seen?.node.type === 'database')
          related.set(field.databaseId, seen.node);
      }
      const formulas = compareFormulas(
        { rootId: databaseRow.root_id, fields: node.fields },
        from,
        to,
        (id) => related.get(id)
      );
      const sync = await ctx.trx
        .selectFrom('notion_sync_targets')
        .select('database_id')
        .where('database_id', '=', input.databaseId)
        .executeTakeFirst();
      return {
        from,
        to,
        views,
        rollups,
        formulas,
        stopped,
        notionSync: !!sync,
      };
    });

  const known = Object.keys(targetOptions(to) ?? {}).length;
  const options = new OptionNames(targetOptions(to) ?? {}, true);
  const preview: FieldChangePreview = {
    total: 0,
    empty: 0,
    converted: 0,
    unconverted: 0,
    samples: [],
    options: { added: 0, total: known, max: maxConvertedOptions },
    views,
    rollups,
    formulas: [
      ...formulas.formulas,
      ...stopped.map((name) => ({ name, errors: 0, changed: 0, stops: true })),
    ],
    notionSync,
  };
  let cursor = '';
  let more = true;
  while (more) {
    const rows = await readRows(database, workspaceId, input.databaseId, {
      cursor,
      limit: 2_000,
    });
    const results = formulas.formulas.length
      ? await readSavedResults(rows.map(({ id }) => id))
      : null;
    for (const { id, attributes } of rows) {
      const { status, value } = convertRow(
        attributes.fields,
        from,
        to,
        options
      );
      if (results) formulas.addRow(attributes, value, results.get(id) ?? {});
      preview.total += 1;
      preview[status] += 1;
      if (status !== 'unconverted' || preview.samples.length >= 5) continue;
      preview.samples.push({
        name: attributes.name,
        text: cellText(attributes, from).slice(0, 200),
      });
    }
    more = rows.length === 2_000;
    cursor = rows.at(-1)?.id ?? cursor;
  }
  if (to.type === 'select' || to.type === 'multi_select') {
    preview.options.added = options.added;
    preview.options.total = known + options.added;
  } else preview.options.total = 0;
  return preview;
};

/** The rollups that formulas read, as they were last worked out. */
const readSavedResults = async (recordIds: string[]) => {
  if (!recordIds.length) return new Map<string, StoredResults>();
  const rows = await database
    .selectFrom('record_results')
    .select(['record_id', 'data'])
    .where('record_id', 'in', recordIds)
    .execute();
  return new Map(rows.map((row) => [row.record_id, row.data as StoredResults]));
};

const cellText = (record: RecordAttributes, field: ConvertibleField) => {
  const cell = readFieldCell(record.fields, field);
  return cell.text ?? cell.original ?? '';
};

/** The last revision in a Space, with no earlier one still on its way. */
const readRevision = (databaseId: string) =>
  database.transaction().execute(async (trx) => {
    const rootId = await lockSpace(trx, databaseId);
    const row = await trx
      .selectFrom('node_updates')
      .select('revision')
      .where('root_id', '=', rootId)
      .orderBy('revision', 'desc')
      .limit(1)
      .executeTakeFirst();
    return String(row?.revision ?? 0);
  });

/** Holds every write in the Space until the transaction ends. */
const lockSpace = async (
  trx: Transaction<DatabaseSchema>,
  databaseId: string
) => {
  const readRoot = () =>
    trx
      .selectFrom('nodes')
      .select('root_id')
      .where('id', '=', databaseId)
      .executeTakeFirst();
  const node = await readRoot();
  if (!node) throw repairUnavailable();
  await trx
    .selectFrom('node_paths')
    .select('level')
    .where('ancestor_id', '=', node.root_id)
    .where('descendant_id', '=', node.root_id)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
  if ((await readRoot())?.root_id !== node.root_id)
    throw new Error('The database moved to another Space.');
  return node.root_id;
};

type Change = { row: Row; value: FieldValue | undefined };

const planRows = (
  rows: Row[],
  from: ConvertibleField,
  to: ConvertibleField,
  options: OptionNames
) => {
  let unconverted = 0;
  const changes: Change[] = [];
  for (const row of rows) {
    const { fields } = row.attributes;
    const { status, value } = convertRow(fields, from, to, options);
    if (status === 'unconverted') unconverted += 1;
    if (JSON.stringify(fields[to.id]) !== JSON.stringify(value))
      changes.push({ row, value });
  }
  return { changes, unconverted };
};

/**
 * Writes the new values. A row somebody edited since it was read is left for
 * the next pass. The rows keep the time and the person of their last edit: a
 * table sorted by either would otherwise be turned over by the change.
 */
const writeRows = async (
  trx: Transaction<DatabaseSchema>,
  changes: Change[],
  fieldId: string
) => {
  const rows = await trx
    .selectFrom('nodes')
    .select([
      'id',
      'root_id',
      'workspace_id',
      'revision',
      'created_at',
      'created_by',
      'updated_at',
      'updated_by',
    ])
    .where(
      'id',
      'in',
      changes.map(({ row }) => row.id)
    )
    .orderBy('id')
    .forNoKeyUpdate()
    .execute();
  const current = new Map(rows.map((row) => [row.id, row]));
  const fresh = changes.filter(
    ({ row }) => String(current.get(row.id)?.revision) === String(row.revision)
  );
  if (!fresh.length) return null;

  const updates = await trx
    .selectFrom('node_updates')
    .select(['node_id', 'data'])
    .where(
      'node_id',
      'in',
      fresh.map(({ row }) => row.id)
    )
    .execute();
  const docs = new Map(fresh.map(({ row }) => [row.id, new YDoc()]));
  for (const { node_id, data } of updates) docs.get(node_id)!.applyUpdate(data);

  const schema = getNodeModel('record').attributesSchema;
  const written = fresh.flatMap(({ row, value }) => {
    const doc = docs.get(row.id)!;
    const before = doc.getObject<RecordAttributes>();
    const fields = { ...before.fields };
    if (value) fields[fieldId] = value;
    else delete fields[fieldId];
    const data = doc.update(schema, { ...before, fields });
    if (!data) return [];
    const node = current.get(row.id)!;
    return [
      {
        attributes: JSON.stringify(doc.getObject()),
        update: {
          id: generateId(IdType.Update),
          node_id: node.id,
          root_id: node.root_id,
          workspace_id: node.workspace_id,
          data,
          created_at: node.updated_at ?? node.created_at,
          created_by: node.updated_by ?? node.created_by,
        },
      },
    ];
  });
  if (!written.length) return null;
  const revisions = await trx
    .insertInto('node_updates')
    .values(written.map(({ update }) => update))
    .returning(['node_id', 'revision'])
    .execute();
  const attributes = new Map(
    written.map((row) => [row.update.node_id, row.attributes])
  );
  await sql`
    update nodes set attributes = changed.attributes, revision = changed.revision
    from unnest(
      ${revisions.map((row) => row.node_id)}::text[],
      ${revisions.map((row) => attributes.get(row.node_id)!)}::jsonb[],
      ${revisions.map((row) => String(row.revision))}::bigint[]
    ) as changed(id, attributes, revision)
    where nodes.id = changed.id
  `.execute(trx);
  const first = written[0]!.update;
  return {
    nodeId: first.node_id,
    rootId: first.root_id,
    workspaceId: first.workspace_id,
  };
};

const publish = (written: Awaited<ReturnType<typeof writeRows>>) => {
  if (written) eventBus.publish({ type: 'node.updated', ...written });
};

/** Writes a database or a view the change reaches. */
const writeNode = async (
  trx: Transaction<DatabaseSchema>,
  nodeId: string,
  userId: string,
  change: (attributes: NodeAttributes) => NodeAttributes
) => {
  const node = await trx
    .selectFrom('nodes')
    .select(['id', 'type', 'root_id', 'workspace_id'])
    .where('id', '=', nodeId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!node) return null;
  const doc = new YDoc();
  for (const { data } of await fetchNodeUpdates(nodeId, trx))
    doc.applyUpdate(data);
  const data = doc.update(
    getNodeModel(node.type).attributesSchema,
    change(doc.getObject<NodeAttributes>())
  );
  if (!data) return null;
  const date = new Date();
  const { revision } = await trx
    .insertInto('node_updates')
    .values({
      id: generateId(IdType.Update),
      node_id: node.id,
      root_id: node.root_id,
      workspace_id: node.workspace_id,
      data,
      created_at: date,
      created_by: userId,
    })
    .returning('revision')
    .executeTakeFirstOrThrow();
  await trx
    .updateTable('nodes')
    .set({
      attributes: JSON.stringify(doc.getObject()),
      updated_at: date,
      updated_by: userId,
      revision,
    })
    .where('id', '=', node.id)
    .execute();
  return {
    nodeId: node.id,
    rootId: node.root_id,
    workspaceId: node.workspace_id,
  };
};

const startPass = async (state: State, again = false) => {
  state.pass = again ? 1 : state.pass + 1;
  state.since = again ? '0' : state.passStart;
  state.passStart = await readRevision(state.databaseId);
  state.cursor = '';
  state.changed = 0;
  if (state.pass === 1) {
    state.processed = 0;
    state.unconverted = 0;
    state.total = await countRows(state.workspaceId, state.databaseId);
  }
};

const checkOptions = (to: ConvertibleField) => {
  if (Object.keys(targetOptions(to) ?? {}).length > maxConvertedOptions)
    throw repairConflict(
      `This would make more than ${maxConvertedOptions} options.`
    );
};

/** Converts rows for one slice. True when it is time to switch the column. */
const convertRows = async (state: State) => {
  const node = await inTransaction(
    state.workspaceId,
    state.userId,
    false,
    async (ctx) => (await readDatabase(ctx, state.databaseId)).node
  );
  const from = readField(node, state.fieldId);
  // An option renamed while the rows were read changes what they become.
  if (state.pass === 0 || state.sourceOptions !== optionsKey(from)) {
    state.sourceOptions = optionsKey(from);
    await startPass(state, true);
  }
  const to = planTarget(from, state);
  const options = new OptionNames(targetOptions(to) ?? {}, true);
  const deadline = Date.now() + sliceTime;

  while (Date.now() < deadline) {
    const rows = await readRows(database, state.workspaceId, state.databaseId, {
      cursor: state.cursor,
      since: state.since,
      limit: readSize,
    });
    const { changes, unconverted } = planRows(rows, from, to, options);
    checkOptions(to);
    state.options = targetOptions(to);
    for (let at = 0; at < changes.length; at += writeSize) {
      const written = await database.transaction().execute(async (trx) => {
        // The Space first, then its rows, in the order every write takes them.
        await waitForSpaceMoves(trx, await readRootId(trx, state.databaseId));
        return writeRows(trx, changes.slice(at, at + writeSize), to.id);
      });
      publish(written);
    }
    state.changed += changes.length;
    if (state.pass === 1) {
      state.processed += rows.length;
      state.unconverted += unconverted;
    }
    if (rows.length === readSize) {
      state.cursor = rows.at(-1)!.id;
      continue;
    }
    if (state.pass > 1 && (state.changed < tailSize || state.pass >= maxPasses))
      return true;
    await startPass(state);
  }
  return false;
};

const readRootId = async (db: Kysely<DatabaseSchema>, nodeId: string) => {
  const node = await db
    .selectFrom('nodes')
    .select('root_id')
    .where('id', '=', nodeId)
    .executeTakeFirst();
  if (!node) throw repairUnavailable();
  return node.root_id;
};

/** Switches the column. False when the rows have to be read again first. */
const switchField = async (state: State) => {
  const events = await inTransaction(
    state.workspaceId,
    state.userId,
    true,
    async (ctx) => {
      const { trx } = ctx;
      if (await redis.exists(cancelKey(state.id))) return null;
      const { node } = await readDatabase(ctx, state.databaseId);
      const from = readField(node, state.fieldId);
      if (state.sourceOptions !== optionsKey(from)) return null;
      const to = planTarget(from, state);
      const options = new OptionNames(targetOptions(to) ?? {}, true);
      const rows = await readRows(trx, state.workspaceId, state.databaseId, {
        since: state.passStart,
      });
      const { changes } = planRows(rows, from, to, options);
      checkOptions(to);
      const events = [];
      for (let at = 0; at < changes.length; at += writeSize)
        events.push(
          await writeRows(trx, changes.slice(at, at + writeSize), to.id)
        );
      for (const view of await readViews(trx, state.databaseId))
        events.push(
          await writeNode(
            trx,
            view.id,
            ctx.user.id,
            (attributes) =>
              adaptViewToField(attributes as DatabaseViewAttributes, to).view
          )
        );
      for (const { row } of await readReferring(
        trx,
        state.workspaceId,
        from.id
      )) {
        if (row.id === state.databaseId) continue;
        events.push(
          await writeNode(trx, row.id, ctx.user.id, (attributes) => ({
            ...(attributes as DatabaseAttributes),
            fields: replaceFieldReferences(
              (attributes as DatabaseAttributes).fields,
              from.id,
              to.id
            ),
          }))
        );
      }
      events.push(
        await writeNode(trx, state.databaseId, ctx.user.id, (attributes) => {
          const current = attributes as DatabaseAttributes;
          return { ...current, fields: changeField(current.fields, from, to) };
        })
      );
      return events;
    },
    async (trx) => {
      await lockSpace(trx, state.databaseId);
    }
  );
  if (!events) return false;
  events.forEach(publish);
  return true;
};

const finish = (state: State, phase: State['phase'], message?: string) => {
  state.phase = phase;
  state.message = message;
};

/** One slice of a change. Another job is queued while there is more to do. */
export const runFieldChange = async (job: FieldChangeJob) => {
  const state = await readState(job.databaseId);
  if (
    !state ||
    state.id !== job.id ||
    state.step !== job.step ||
    state.phase !== 'running'
  )
    return;
  let delay: number | undefined;
  try {
    if (await redis.exists(cancelKey(state.id))) finish(state, 'cancelled');
    else if ((await convertRows(state)) && (await switchField(state)))
      finish(state, 'done');
    state.retries = 0;
  } catch (error) {
    if (error instanceof NotionRepairError)
      finish(state, 'failed', error.message);
    else {
      logger.error(error, 'Failed to change the type of a column');
      state.retries += 1;
      delay = state.retries * 1_000;
      if (state.retries > maxRetries)
        finish(state, 'failed', 'The server could not finish the change.');
    }
  }
  state.step += 1;
  state.beat = Date.now();
  await saveState(state);
  if (state.phase === 'running') await enqueue(state, delay);
};

const toStatus = (state: State | null): FieldChangeStatus =>
  state
    ? {
        phase: state.phase,
        fieldId: state.fieldId,
        type: state.type,
        processed: Math.min(state.processed, state.total),
        total: state.total,
        unconverted: state.unconverted,
        message: state.message,
      }
    : { phase: 'none', processed: 0, total: 0, unconverted: 0 };

export const startFieldChange = async (
  workspaceId: string,
  userId: string,
  input: FieldChangeInput
): Promise<FieldChangeStatus> => {
  await inTransaction(workspaceId, userId, false, async (ctx) => {
    const { node } = await readDatabase(ctx, input.databaseId);
    checkInput(readField(node, input.fieldId), input);
  });
  // Two people may press the button at once.
  const first = await redis.set(startKey(input.databaseId), '1', {
    NX: true,
    EX: 5,
  });
  const running = await readState(input.databaseId);
  if (first && running?.phase === 'running')
    await redis.del(startKey(input.databaseId));
  if (!first || running?.phase === 'running')
    throw repairConflict(
      'Another column of this database is being changed. Try again when it is done.'
    );
  // A change that was stopped left values under its new ID. Trying it again
  // writes only what is missing.
  const earlier =
    running?.fieldId === input.fieldId && running.type === input.type
      ? running
      : null;
  const state: State = {
    id: generateId(IdType.Update),
    step: 0,
    beat: Date.now(),
    retries: 0,
    workspaceId,
    userId,
    databaseId: input.databaseId,
    fieldId: input.fieldId,
    type: input.type,
    zone: input.zone,
    newId: earlier?.newId ?? generateId(IdType.Field),
    options: earlier?.options,
    phase: 'running',
    pass: 0,
    cursor: '',
    since: '0',
    passStart: '0',
    changed: 0,
    processed: 0,
    total: await countRows(workspaceId, input.databaseId),
    unconverted: 0,
  };
  await saveState(state);
  await redis.del(startKey(input.databaseId));
  await enqueue(state);
  return toStatus(state);
};

export const readFieldChange = async (
  workspaceId: string,
  userId: string,
  databaseId: string
): Promise<FieldChangeStatus> => {
  await inTransaction(workspaceId, userId, false, async (ctx) => {
    await readDatabase(ctx, databaseId);
  });
  const state = await readState(databaseId);
  // The queue was lost, or the server stopped before it could add a job.
  if (state?.phase === 'running' && Date.now() - state.beat > stalledAfter) {
    state.step += 1;
    state.beat = Date.now();
    await saveState(state);
    await enqueue(state);
  }
  return toStatus(state);
};

/** Stops a change. One that is already switching the column still ends. */
export const cancelFieldChange = async (
  workspaceId: string,
  userId: string,
  databaseId: string
): Promise<FieldChangeStatus> => {
  await inTransaction(workspaceId, userId, false, async (ctx) => {
    await readDatabase(ctx, databaseId);
  });
  const state = await readState(databaseId);
  if (state?.phase === 'running')
    await redis.set(cancelKey(state.id), '1', { EX: keptFor });
  return toStatus(state);
};
