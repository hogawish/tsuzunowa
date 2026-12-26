import { sql } from 'kysely';

import type {
  AccessChangeKind,
  AccessHistoryEntry,
  AccessHistoryPage,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';

import { type AccessReader, mapWithLimit } from './access';

/** `null` reads the whole server. Only server operators may ask for that. */
export type HistoryScope = string | null;

export type HistoryFilter = {
  before?: string;
  kind?: AccessChangeKind;
  /** A workspace user or account that the change was about. */
  subject?: string;
  /** Only changes that gave strong access within these days. */
  strongWithinDays?: number;
};

// Being given control over other people's access, or over everything. Whoever
// makes a workspace or space controls it from the start, which is not news.
const gaveStrongAccess = sql<boolean>`((
  (h.kind = 'workspace_role' and (
    (h.after->>'role' = 'owner' and h.before->>'role' is distinct from 'owner') or
    (h.after->>'role' = 'admin' and
      coalesce(h.before->>'role', '') not in ('owner', 'admin'))
  )) or
  (h.kind = 'space_access' and h.after->>'role' = 'admin'
    and h.before->>'role' is distinct from 'admin') or
  (h.kind in ('server_operator', 'management_key', 'workspace_creation',
    'membership_delegation') and h.action = 'added')
) and not (h.action = 'added' and (
  (h.kind = 'workspace_role' and exists (
    select 1 from workspaces made where made.id = h.workspace_id
      and made.created_by = h.subject_account_id
      and h.occurred_at < made.created_at + interval '1 minute')) or
  (h.kind = 'space_access' and exists (
    select 1 from nodes made where made.id = h.target_id
      and made.created_by = h.subject_id
      and h.occurred_at < made.created_at + interval '1 minute'))
)))`;

export const readAccessHistory = async (
  scope: HistoryScope,
  readerFor: (workspaceId: string) => Promise<AccessReader>,
  filter: HistoryFilter,
  limit: number
): Promise<AccessHistoryPage> => {
  let query = database
    .selectFrom('access_history as h')
    .leftJoin('workspaces as workspace', 'workspace.id', 'h.workspace_id')
    .leftJoin('accounts as actor', 'actor.id', 'h.actor_account_id')
    .leftJoin('agent_keys as agent', (join) =>
      join.on(sql`agent.id::text`, '=', sql.ref('h.actor_key_id'))
    )
    .leftJoin('agent_management_keys as management', (join) =>
      join.on(sql`management.id::text`, '=', sql.ref('h.actor_key_id'))
    )
    .leftJoin('accounts as subject', 'subject.id', 'h.subject_account_id')
    .leftJoin('workspace_groups as subject_group', (join) =>
      join
        .onRef('subject_group.id', '=', 'h.subject_id')
        .on('h.subject_type', '=', 'group')
    )
    .leftJoin('workspace_groups as target_group', (join) =>
      join
        .onRef('target_group.id', '=', 'h.target_id')
        .on('h.target_type', '=', 'group')
    )
    .selectAll('h')
    .select([
      'workspace.name as workspace_name',
      'actor.name as actor_name',
      sql<string | null>`coalesce(agent.name, management.name)`.as('key_name'),
      'subject.name as subject_name',
      'subject.email as subject_email',
      'subject_group.name as subject_group_name',
      'target_group.name as target_group_name',
    ])
    .orderBy('h.sequence', 'desc')
    .limit(limit + 1);
  if (scope !== null) query = query.where('h.workspace_id', '=', scope);
  if (filter.before) query = query.where('h.sequence', '<', filter.before);
  if (filter.kind) query = query.where('h.kind', '=', filter.kind);
  if (filter.subject)
    query = query.where((eb) =>
      eb.or([
        eb('h.subject_id', '=', filter.subject!),
        eb('h.subject_account_id', '=', filter.subject!),
      ])
    );
  if (filter.strongWithinDays)
    query = query
      .where(gaveStrongAccess)
      .where(
        'h.occurred_at',
        '>',
        sql<Date>`now() - ${filter.strongWithinDays * 24} * interval '1 hour'`
      );
  const [rows, state] = await Promise.all([
    query.execute(),
    database
      .selectFrom('access_history_state')
      .select('value')
      .where('key', '=', 'started')
      .executeTakeFirstOrThrow(),
  ]);

  const entries = await mapWithLimit(
    rows.slice(0, limit),
    async (row): Promise<AccessHistoryEntry> => ({
      id: row.sequence,
      occurredAt: row.occurred_at.toISOString(),
      workspace: row.workspace_id
        ? { id: row.workspace_id, name: row.workspace_name }
        : null,
      actor: {
        type: row.actor_type,
        accountId: row.actor_account_id,
        name: row.actor_name,
        keyId: row.actor_key_id,
        keyName: row.key_name,
        source: row.actor_source,
      },
      kind: row.kind,
      action: row.action,
      subject:
        row.subject_type && row.subject_id
          ? {
              type: row.subject_type,
              id: row.subject_id,
              // A deleted group keeps the name that was recorded with it.
              name:
                row.subject_group_name ??
                (row.kind === 'group'
                  ? String((row.after ?? row.before)?.name ?? '') || null
                  : row.subject_type.endsWith('_key')
                    ? String((row.after ?? row.before)?.name ?? '') || null
                    : row.subject_name),
              email:
                row.subject_type === 'email'
                  ? row.subject_id
                  : row.subject_email,
            }
          : null,
      target: await (async () => {
        const { target_type: type, target_id: id } = row;
        if (type === 'server' || !id) return null;
        if (type === 'workspace') return { id, type, name: row.workspace_name };
        if (type === 'group') return { id, type, name: row.target_group_name };
        return (await readerFor(row.workspace_id!)).readItem(id, type);
      })(),
      before: row.before,
      after: row.after,
      reason:
        row.reason === null
          ? null
          : {
              text:
                row.workspace_id &&
                row.target_id &&
                (await (
                  await readerFor(row.workspace_id)
                ).canReadReason(row.target_id))
                  ? row.reason
                  : null,
            },
    })
  );
  return {
    entries,
    nextBefore: rows.length > limit ? entries.at(-1)!.id : null,
    recordedSince: new Date(state.value as string).toISOString(),
    retentionDays: config.administration.accessHistoryRetentionDays,
  };
};
