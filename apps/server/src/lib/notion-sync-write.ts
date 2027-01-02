import { sql, type Kysely } from 'kysely';

import {
  AccountStatus,
  UserStatus,
  WorkspaceStatus,
  getNodeModel,
  type RecordAttributes,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { eventBus } from '@colanode/server/lib/event-bus';
import { getUserSpaceGroupRoles } from '@colanode/server/lib/groups';

import { notionSnapshotDigest, sameValue } from './notion-migration-plan';
import {
  assertNotionUnrestricted,
  externalIdentity,
  secretVersion,
} from './notion-read-controls';
import {
  persistRepairAttributes,
  readRepairNode,
  type RepairContext,
} from './notion-repair-context';
import type { Checkpoint, SyncTarget } from './notion-sync-targets';

export async function assertSyncGrant(
  t: SyncTarget,
  db: Kysely<DatabaseSchema> = database,
  lock = false
) {
  if (t.grant_revoked) throw Error('sync-source-approval-required');
  const query = db
    .selectFrom('notion_connections as connection')
    .innerJoin(
      'notion_connection_identities as identity',
      'identity.connection_id',
      'connection.id'
    )
    .select([
      'connection.secret',
      'connection.enabled',
      'identity.secret_version',
      'identity.bot_id',
      'identity.external_workspace_id',
      'identity.credential_key',
    ])
    .where('connection.id', '=', t.connection_id)
    .where('connection.workspace_id', '=', t.workspace_id);
  const row = await (
    lock ? query.forShare(['connection', 'identity']) : query
  ).executeTakeFirst();
  if (
    !row?.enabled ||
    row.secret_version !== secretVersion(row.secret) ||
    row.secret_version !== t.secret_version ||
    externalIdentity(row) !== t.external_identity
  )
    throw Error('sync-source-approval-required');
  await assertNotionUnrestricted(row, db, lock);
}

// No upstream network work inside this transaction. Lock the grant, account,
// group ACL and ancestry before checking current record permissions and CAS.
// Revocation either commits first (and is observed), or waits for this commit.
// The same goes for a lock on the record, which leaves it as it is.
export async function applySyncRecord(
  t: SyncTarget,
  cp: Checkpoint,
  runId: string,
  recordId: string,
  assertLease: () => Promise<void>,
  updater: (current: RecordAttributes) => RecordAttributes | null
): Promise<'written' | 'locked'> {
  const event = await database
    .transaction()
    .setIsolationLevel('read committed')
    .execute(async (trx) => {
      const current = await trx
        .selectFrom('notion_sync_targets')
        .selectAll()
        .where('database_id', '=', t.database_id)
        .forShare()
        .executeTakeFirst();
      const run = await trx
        .selectFrom('notion_migration_runs')
        .select(['status', 'actor_id', 'execution'])
        .where('id', '=', runId)
        .forShare()
        .executeTakeFirst();
      if (
        !current ||
        current.version !== cp.version ||
        current.active_run_id !== runId ||
        run?.status !== 'running' ||
        run.execution !== cp.execution ||
        run.actor_id !== current.actor_id
      )
        throw Error('sync-policy-changed');
      await assertSyncGrant(current, trx, true);
      const settings = await trx
        .selectFrom('notion_sync_settings')
        .select('enabled')
        .where('workspace_id', '=', t.workspace_id)
        .forShare()
        .executeTakeFirstOrThrow();
      if (cp.automatic && (!settings.enabled || current.policy === 'off'))
        throw Error('sync-policy-changed');
      const member = await trx
        .selectFrom('users')
        .innerJoin('accounts', 'accounts.id', 'users.account_id')
        .innerJoin('workspaces', 'workspaces.id', 'users.workspace_id')
        .select(['users.id', 'users.role', 'users.account_id'])
        .where('users.id', '=', t.actor_id)
        .where('users.workspace_id', '=', t.workspace_id)
        .where('users.status', '=', UserStatus.Active)
        .where('users.role', '!=', 'none')
        .where('accounts.status', '=', AccountStatus.Active)
        .where('workspaces.status', '=', WorkspaceStatus.Active)
        .forShare(['users', 'accounts', 'workspaces'])
        .executeTakeFirst();
      if (!member) throw Error('destination-unavailable');
      const ctx: RepairContext = {
        trx,
        lock: true,
        user: {
          id: member.id,
          role: member.role as RepairContext['user']['role'],
          accountId: member.account_id,
          workspaceId: t.workspace_id,
          groupRoles: await getUserSpaceGroupRoles(
            t.workspace_id,
            member.id,
            trx,
            true
          ),
        },
      };
      const anchor = await trx
        .selectFrom('nodes')
        .select('root_id')
        .where('id', '=', recordId)
        .where('workspace_id', '=', t.workspace_id)
        .executeTakeFirstOrThrow();
      await trx
        .selectFrom('node_paths')
        .select('level')
        .where('ancestor_id', '=', anchor.root_id)
        .where('descendant_id', '=', anchor.root_id)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      // Lock nodes before re-reading so direct ACL edits and moves serialize too.
      await sql`select nodes.id from nodes join node_paths on nodes.id = node_paths.ancestor_id where node_paths.descendant_id = ${recordId} order by nodes.id for update of nodes`.execute(
        trx
      );
      const item = await readRepairNode(ctx, recordId);
      const parent = item.nodes.at(-2);
      if (
        item.node.type !== 'record' ||
        item.node.publicationId ||
        item.node.parentId !== t.database_id ||
        item.node.databaseId !== t.database_id ||
        parent?.type !== 'database' ||
        parent.locked ||
        parent.parentId !== t.parent_id ||
        notionSnapshotDigest({ fields: parent.fields }) !==
          (t.config as { targetSchema?: string }).targetSchema
      )
        throw Error('sync-destination-schema-changed');
      if (item.node.locked) return null;
      const next = updater(item.node);
      if (
        !next ||
        !getNodeModel('record').canUpdateAttributes({
          user: ctx.user,
          tree: item.nodes,
          node: item.node,
          attributes: next,
        }) ||
        !getNodeModel('database').canUpdateAttributes({
          user: ctx.user,
          tree: item.nodes.slice(0, -1),
          node: parent,
          attributes: parent,
        })
      )
        throw Error('destination-unavailable');
      // People membership changes are fenced with the assignment, too.
      const ids = [
        ...new Set(
          Object.entries(next.fields).flatMap(([key, value]) =>
            parent.fields[key]?.type === 'collaborator' &&
            !sameValue(
              item.node.type === 'record' ? item.node.fields[key] : undefined,
              value
            ) &&
            value.type === 'string_array'
              ? value.value
              : []
          )
        ),
      ];
      if (ids.length) {
        const members = await trx
          .selectFrom('users')
          .select('id')
          .where('id', 'in', ids)
          .where('workspace_id', '=', t.workspace_id)
          .where('status', '=', UserStatus.Active)
          .where('role', '!=', 'none')
          .forShare()
          .execute();
        if (members.length !== ids.length)
          throw Error('sync-member-unavailable');
      }
      await assertLease();
      // Only attributes, not mapped metadata, enter the collaborative document.
      return persistRepairAttributes(ctx, item.row, {
        ...item.row.attributes,
        type: 'record',
        name: next.name,
        fields: next.fields,
      } as RecordAttributes);
    });
  if (!event) return 'locked';
  eventBus.publish(event);
  return 'written';
}
