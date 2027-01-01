import { sql, type Transaction } from 'kysely';

import { AccountStatus, UserStatus, WorkspaceStatus } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type {
  AccountCaseMembership,
  DatabaseSchema,
} from '@colanode/server/data/schema';

type Tx = Transaction<DatabaseSchema>;
type Mode = 'preview' | 'apply' | 'undo';
type Pair = { sourceId: string; targetId: string };
type Column = { table_name: string; column_name: string; data_type: string };
type Catalog = { schema: string; tables: string[]; columns: Column[] };
type PlannedMembership = Omit<AccountCaseMembership, 'revisionAfter'>;

const historyOnly = new Set([
  'access_history',
  'account_case_repairs',
  // A counter that the database advances when a membership ends, also by a
  // repair. It gives no access.
  'agent_membership_epochs',
  'kysely_migration',
  'kysely_migration_lock',
]);
const credentialColumn =
  /password|secret|token|cipher|credential|salt|nonce|verification_code/i;

const readCatalog = async (trx: Tx): Promise<Catalog> => {
  const schema = (
    await sql<{
      schema: string | null;
    }>`select current_schema() as schema`.execute(trx)
  ).rows[0]?.schema;
  if (!schema) throw new Error('The database schema is unavailable.');
  const { rows: columns } = await sql<Column>`
    select r.relname as table_name, a.attname as column_name,
      pg_catalog.format_type(a.atttypid, null) as data_type
    from pg_catalog.pg_class r
    join pg_catalog.pg_namespace n on n.oid = r.relnamespace
    join pg_catalog.pg_attribute a on a.attrelid = r.oid
    where n.nspname = ${schema} and r.relkind in ('r', 'p')
      and a.attnum > 0 and not a.attisdropped
    order by r.relname, a.attnum
  `.execute(trx);
  return {
    schema,
    columns,
    tables: [...new Set(columns.map(({ table_name }) => table_name))],
  };
};

const readReferences = async (
  trx: Tx,
  catalog: Catalog,
  ids: string[],
  sourceUserIds: string[],
  address?: string
) => {
  const references: string[] = [];
  for (const table of catalog.tables) {
    if (table === 'accounts' || historyOnly.has(table)) continue;
    const candidates = catalog.columns.filter(
      ({ table_name, column_name, data_type }) =>
        table_name === table &&
        !credentialColumn.test(column_name) &&
        ([
          'text',
          'character varying',
          'character',
          'uuid',
          'json',
          'jsonb',
        ].includes(data_type) ||
          data_type.endsWith('[]') ||
          (data_type === 'bytea' &&
            column_name === 'data' &&
            ['node_updates', 'document_updates'].includes(table)))
    );
    if (!candidates.length) continue;
    const columns = candidates.map(({ column_name, data_type }) => {
      const ref = sql.ref(`candidate.${column_name}`);
      // Values remain in PostgreSQL. Only names of matching columns leave it.
      const match =
        data_type === 'bytea'
          ? sql`position(convert_to(needle, 'UTF8') in ${ref}) > 0`
          : sql`strpos(${ref}::text, needle) > 0`;
      const email =
        address &&
        column_name === 'email' &&
        ['page_invitations', 'space_invitations'].includes(table)
          ? sql`or (lower(${ref}) = lower(${address}::text) and candidate.expires_at > now())`
          : sql``;
      return sql`(${column_name}::text, (exists (select 1 from unnest(${ids}::text[]) as needles(needle) where ${match}) ${email}))`;
    });
    const { rows } = await sql<{ column_name: string }>`
      select distinct hit.column_name from ${sql.id(catalog.schema, table)} candidate
      cross join lateral (values ${sql.join(columns)}) hit(column_name, present)
      where hit.present
      ${table === 'users' ? sql`and not (candidate.id = any(${sourceUserIds}::varchar[]))` : sql``}
      order by hit.column_name
    `.execute(trx);
    references.push(
      ...rows.map(({ column_name }) => `${table}.${column_name}`)
    );
  }
  return references;
};

const blocked = (reason: string, references: string[] = []) => ({
  status: 'blocked' as const,
  reason,
  references,
});

const readPair = async (trx: Tx, { sourceId, targetId }: Pair) => {
  const accounts = await trx
    .selectFrom('accounts')
    .select(['id', 'email', 'status', 'updated_at'])
    .select(
      sql<boolean>`password is null and attributes is null`.as(
        'untouchedCredentials'
      )
    )
    .where('id', 'in', [sourceId, targetId])
    .execute();
  return {
    source: accounts.find(({ id }) => id === sourceId),
    target: accounts.find(({ id }) => id === targetId),
  };
};

const activeSuspension = (trx: Tx, pair: Pair) =>
  trx
    .selectFrom('account_suspensions')
    .select('account_id')
    .where('account_id', 'in', [pair.sourceId, pair.targetId])
    .where('resumed_at', 'is', null)
    .executeTakeFirst();

const planRepair = async (trx: Tx, pair: Pair, catalog: Catalog) => {
  const { source, target } = await readPair(trx, pair);
  if (!source || !target) return blocked('account-not-found');
  if (
    source.status !== AccountStatus.Pending ||
    !source.untouchedCredentials ||
    source.updated_at !== null ||
    target.status !== AccountStatus.Active ||
    (await activeSuspension(trx, pair))
  )
    return blocked('pair-is-not-unused-invitation-and-active-account');
  const variants = await trx
    .selectFrom('accounts')
    .select('id')
    .where(
      sql<string>`lower(email)`,
      '=',
      sql<string>`lower(${source.email}::text)`
    )
    .execute();
  if (variants.length !== 2 || !variants.some(({ id }) => id === target.id))
    return blocked('case-variant-group-is-not-this-pair');

  const devices = await trx
    .selectFrom('devices')
    .select('account_id')
    .distinct()
    .where('account_id', 'in', [source.id, target.id])
    .execute();
  if (
    devices.some(({ account_id }) => account_id === source.id) ||
    !devices.some(({ account_id }) => account_id === target.id)
  )
    return blocked('device-history-does-not-confirm-the-pair');

  const members = await trx
    .selectFrom('users')
    .innerJoin('workspaces', 'workspaces.id', 'users.workspace_id')
    .select([
      'users.id',
      'users.account_id',
      'users.workspace_id',
      'users.email',
      'users.role',
      'users.status',
      'workspaces.status as workspaceStatus',
    ])
    .where('users.account_id', 'in', [source.id, target.id])
    .orderBy('users.id')
    .execute();
  const sourceMembers = members.filter(
    ({ account_id }) => account_id === source.id
  );
  const byWorkspace = new Map(
    members
      .filter(({ account_id }) => account_id === target.id)
      .map((member) => [member.workspace_id, member])
  );
  const plan: PlannedMembership[] = [];
  for (const row of sourceMembers) {
    if (row.status !== UserStatus.Active || row.role === 'none') continue;
    const overlap = byWorkspace.get(row.workspace_id);
    if (
      !overlap &&
      (row.workspaceStatus !== WorkspaceStatus.Active ||
        !['guest', 'collaborator'].includes(row.role))
    )
      return blocked('source-membership-is-privileged-or-workspace-inactive');
    plan.push({
      userId: row.id,
      workspaceId: row.workspace_id,
      originalEmail: row.email,
      role: row.role,
      status: row.status,
      action: overlap ? 'retire' : 'move',
    });
  }
  const sourceIds = sourceMembers.map(({ id }) => id);
  const references = await readReferences(
    trx,
    catalog,
    [source.id, ...sourceIds],
    sourceIds,
    source.email
  );
  if (references.length)
    return blocked('explicit-reference-requires-review', references);

  const retiredEmail = `${source.id}@case-recovery.invalid`;
  if (
    await trx
      .selectFrom('accounts')
      .select('id')
      .where('email', '=', retiredEmail)
      .executeTakeFirst()
  )
    return blocked('retirement-address-in-use');
  return {
    status: 'ready' as const,
    plan,
    source,
    target,
    retiredEmail,
    sourceIds,
  };
};

const applyRepair = async (
  trx: Tx,
  plan: Extract<Awaited<ReturnType<typeof planRepair>>, { status: 'ready' }>
) => {
  const { source, target, retiredEmail } = plan;
  const changes: AccountCaseMembership[] = [];
  for (const change of plan.plan) {
    const {
      rows: [saved],
    } = await sql<{ revision: string }>`
      update users set
      ${
        change.action === 'move'
          ? sql`account_id = ${target.id}, email = ${target.email}`
          : sql`role = 'none', status = ${UserStatus.Removed}`
      }
      where id = ${change.userId} and account_id = ${source.id}
      returning revision::text as revision
    `.execute(trx);
    if (!saved) throw new Error('Membership changed during case repair.');
    changes.push({ ...change, revisionAfter: saved.revision });
  }
  await sql`update accounts set email = ${retiredEmail}, status = ${AccountStatus.Suspended} where id = ${source.id}`.execute(
    trx
  );
  await trx
    .insertInto('account_case_repairs')
    .values({
      source_id: source.id,
      target_id: target.id,
      source_email: source.email,
      target_email: target.email,
      retired_email: retiredEmail,
      memberships: JSON.stringify(changes),
      source_member_ids: JSON.stringify(plan.sourceIds),
    })
    .execute();
  return {
    status: 'applied' as const,
    memberships: changes.map(({ userId, workspaceId, action }) => ({
      userId,
      workspaceId,
      action,
    })),
  };
};

const undoRepair = async (
  trx: Tx,
  pair: Pair,
  catalog: Catalog,
  receipt: Awaited<ReturnType<typeof readReceipt>>
) => {
  if (!receipt || receipt.target_id !== pair.targetId)
    return blocked('no-matching-repair');
  if (receipt.undone_at) return { status: 'already-undone' as const };
  const { source, target } = await readPair(trx, pair);
  if (
    !source ||
    !target ||
    source.email !== receipt.retired_email ||
    source.status !== AccountStatus.Suspended ||
    !source.untouchedCredentials ||
    source.updated_at !== null ||
    target.email !== receipt.target_email ||
    target.status !== AccountStatus.Active ||
    (await activeSuspension(trx, pair))
  )
    return blocked('accounts-changed-since-repair');
  const addresses = await trx
    .selectFrom('accounts')
    .select('id')
    .where(
      sql<string>`lower(email)`,
      '=',
      sql<string>`lower(${receipt.source_email}::text)`
    )
    .execute();
  if (addresses.length !== 1 || addresses[0]?.id !== pair.targetId)
    return blocked('case-variant-group-changed-since-repair');
  const ids = receipt.memberships.map(({ userId }) => userId);
  const members = ids.length
    ? await trx
        .selectFrom('users')
        .select(['id', 'account_id', 'workspace_id', 'revision'])
        .where('id', 'in', ids)
        .execute()
    : [];
  if (
    receipt.memberships.some(
      (saved) =>
        !members.some(
          (current) =>
            current.id === saved.userId &&
            current.workspace_id === saved.workspaceId &&
            current.revision === saved.revisionAfter &&
            current.account_id ===
              (saved.action === 'move' ? pair.targetId : pair.sourceId)
        )
    )
  )
    return blocked('memberships-changed-since-repair');
  const currentSourceMembers = await trx
    .selectFrom('users')
    .select('id')
    .where('account_id', '=', pair.sourceId)
    .execute();
  if (
    currentSourceMembers.some(
      ({ id }) => !receipt.source_member_ids.includes(id)
    )
  )
    return blocked('source-membership-recreated');
  const refs = await readReferences(
    trx,
    catalog,
    [pair.sourceId, ...receipt.source_member_ids],
    receipt.source_member_ids,
    receipt.source_email
  );
  if (refs.length) return blocked('new-reference-requires-review', refs);
  for (const change of receipt.memberships) {
    const taken = await trx
      .selectFrom('users')
      .select('id')
      .where('workspace_id', '=', change.workspaceId)
      .where('account_id', '=', pair.sourceId)
      .where('id', '!=', change.userId)
      .executeTakeFirst();
    if (taken) return blocked('workspace-membership-recreated');
  }
  for (const change of receipt.memberships) {
    await sql`update users set account_id = ${pair.sourceId}, email = ${change.originalEmail}, role = ${change.role}, status = ${change.status}
      where id = ${change.userId}`.execute(trx);
  }
  await sql`update accounts set email = ${receipt.source_email}, status = ${AccountStatus.Pending} where id = ${pair.sourceId}`.execute(
    trx
  );
  await trx
    .updateTable('account_case_repairs')
    .set({ undone_at: new Date() })
    .where('source_id', '=', pair.sourceId)
    .execute();
  return { status: 'undone' as const };
};

const readReceipt = (trx: Tx, sourceId: string) =>
  trx
    .selectFrom('account_case_repairs')
    .selectAll()
    .where('source_id', '=', sourceId)
    .executeTakeFirst();

export const repairCaseVariantAccount = async (mode: Mode, pair: Pair) => {
  if (pair.sourceId === pair.targetId)
    return blocked('choose-two-distinct-accounts');
  return database
    .transaction()
    .setIsolationLevel(
      mode === 'preview' ? 'repeatable read' : 'read committed'
    )
    .setAccessMode(mode === 'preview' ? 'read only' : 'read write')
    .execute(async (trx) => {
      const catalog = await readCatalog(trx);
      if (!catalog.tables.includes('account_case_repairs'))
        return blocked('case-repair-migration-required');
      if (mode !== 'preview') {
        // Refuse a busy database. Membership and reference writers cannot race
        // with the scan and writes once all of these locks have been taken.
        await sql`lock table ${sql.join(catalog.tables.map((table) => sql.id(catalog.schema, table)))} in share row exclusive mode nowait`.execute(
          trx
        );
      }
      const receipt = await readReceipt(trx, pair.sourceId);
      if (mode === 'undo') return undoRepair(trx, pair, catalog, receipt);
      if (receipt)
        return receipt.target_id === pair.targetId && !receipt.undone_at
          ? { status: 'already-applied' as const }
          : blocked('case-repair-journal-already-exists');
      const plan = await planRepair(trx, pair, catalog);
      if (plan.status !== 'ready') return plan;
      if (mode === 'apply') return applyRepair(trx, plan);
      return {
        status: 'ready' as const,
        memberships: plan.plan.map(
          ({ originalEmail: _private, ...change }) => change
        ),
      };
    });
};
