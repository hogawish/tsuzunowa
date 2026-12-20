import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import { sql, type Kysely } from 'kysely';

import {
  createNotionApi,
  NotionRateError,
  type RateAdvice,
} from '@colanode/notion-migration/notion-api';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';

export const secretVersion = (secret: string) =>
  createHash('sha256').update(secret).digest('hex');
type Identity = { bot_id: string | null; external_workspace_id: string | null };
const identityKey = (identity?: Identity) =>
  identity?.bot_id ? 'bot/' + identity.bot_id : null;
export const externalIdentity = (identity: Identity) =>
  identity.bot_id && identity.external_workspace_id
    ? identity.bot_id + '/' + identity.external_workspace_id
    : null;
const endpoint = (path: string) =>
  /\/query(?:\?|$)/.test(path) ? 'query' : 'read';
const keysFor = (
  token: string,
  identity: Identity | undefined,
  path: string
) => {
  const connection =
    identityKey(identity) ?? 'credential/' + secretVersion(token);
  const workspace = identity?.external_workspace_id
    ? 'workspace/' + identity.external_workspace_id
    : 'workspace/unknown';
  // The installation fallback also bounds unknown legacy/PAT identities and
  // registration probes. Plan-independent 350ms spacing stays below 180/min.
  return {
    connection,
    workspace,
    endpoint: workspace + '/' + endpoint(path),
    all: [
      'installation',
      connection,
      workspace,
      workspace + '/' + endpoint(path),
    ].sort(),
  };
};

export async function acquireNotionRead(
  keys: string[],
  db: Kysely<DatabaseSchema> = database,
  explicitProbeKey?: string
) {
  const started = Date.now();
  for (;;) {
    const due = await db.transaction().execute(async (tx) => {
      for (const id of keys)
        await tx
          .insertInto('notion_read_budgets')
          .values({ id })
          .onConflict((c) => c.column('id').doNothing())
          .execute();
      const rows = await tx
        .selectFrom('notion_read_budgets')
        .selectAll()
        .where('id', 'in', keys)
        .orderBy('id')
        .forUpdate()
        .execute();
      if (rows.some((row) => row.blocked && row.id !== explicitProbeKey))
        throw new NotionRateError(true, 0);
      const next = Math.max(
        Date.now(),
        ...rows.map((row) => row.next_at.getTime())
      );
      if (next > Date.now()) return next;
      await tx
        .updateTable('notion_read_budgets')
        .set({ next_at: new Date(Date.now() + 350) })
        .where('id', 'in', keys)
        .execute();
      return 0;
    });
    if (!due) return;
    if (due - Date.now() > 1000 || Date.now() - started > 1500)
      throw new NotionRateError(false, due);
    await delay(Math.max(1, due - Date.now()));
  }
}

export async function noteNotionRate(
  keys: ReturnType<typeof keysFor>,
  advice: RateAdvice
) {
  const ids = advice.blocked ? [keys.connection] : [keys[advice.scope]];
  for (const id of ids)
    await database
      .insertInto('notion_read_budgets')
      .values({
        id,
        next_at: new Date(advice.retryAt),
        blocked: advice.blocked,
      })
      .onConflict((c) =>
        c.column('id').doUpdateSet({
          next_at: sql`greatest(notion_read_budgets.next_at, excluded.next_at)`,
          blocked: sql`notion_read_budgets.blocked OR excluded.blocked`,
        })
      )
      .execute();
}

export function controlledNotionApi(
  token: string,
  identity?: Identity,
  beforeRead?: () => Promise<void>
) {
  return createNotionApi(token, {
    beforeRequest: async (path) => {
      await beforeRead?.();
      await acquireNotionRead(keysFor(token, identity, path).all);
      // Recheck after waiting for another worker's slot.
      await beforeRead?.();
    },
    onRateLimit: async (advice, path) => {
      await noteNotionRate(keysFor(token, identity, path), advice);
      // Release the job lease instead of sleeping through a provider cooldown.
      const fault = new NotionRateError(
        advice.blocked,
        advice.retryAt,
        advice.scope
      );
      fault.providerResponse = true;
      throw fault;
    },
  });
}

export async function probeNotionIdentity(token: string, explicit?: Identity) {
  // Explicit revalidation permits exactly one identity probe through a saved
  // credential restriction. It still consumes the installation/workspace slots.
  const value = await (
    explicit
      ? createNotionApi(token, {
          beforeRequest: async (path) => {
            const keys = keysFor(token, explicit, path);
            await acquireNotionRead(keys.all, database, keys.connection);
          },
          onRateLimit: async (advice, path) => {
            await noteNotionRate(keysFor(token, explicit, path), advice);
            throw new NotionRateError(
              advice.blocked,
              advice.retryAt,
              advice.scope
            );
          },
        })
      : controlledNotionApi(token)
  ).get('/users/me');
  const uuid =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  return {
    bot_id:
      value?.type === 'bot' && uuid.test(value.id)
        ? value.id.toLowerCase().replaceAll('-', '')
        : null,
    external_workspace_id:
      value?.type === 'bot' && uuid.test(value.bot?.workspace_id)
        ? value.bot.workspace_id.toLowerCase().replaceAll('-', '')
        : null,
  } satisfies Identity;
}

export async function readConnectionIdentity(
  connectionId: string,
  secret: string
) {
  const identity = await database
    .selectFrom('notion_connection_identities')
    .selectAll()
    .where('connection_id', '=', connectionId)
    .where('secret_version', '=', secretVersion(secret))
    .executeTakeFirst();
  return identity;
}

export async function assertNotionUnrestricted(
  identity: Identity,
  db: Kysely<DatabaseSchema> = database,
  lock = false
) {
  const key = identityKey(identity);
  if (!key) throw Error('sync-source-approval-required');
  const query = db
    .selectFrom('notion_read_budgets')
    .select('blocked')
    .where('id', '=', key);
  const status = await (lock ? query.forShare() : query).executeTakeFirst();
  if (status?.blocked) throw new NotionRateError(true, 0);
}

// Only an explicit administrator revalidation invokes this operation. Enabling
// a connection or a target never clears a provider restriction.
export async function revalidateNotionIdentity(
  token: string,
  identity: Identity
) {
  const probe = await probeNotionIdentity(token, identity);
  if (
    !externalIdentity(probe) ||
    (externalIdentity(identity) &&
      externalIdentity(probe) !== externalIdentity(identity))
  )
    throw Error('connection-unavailable');
  await database
    .updateTable('notion_read_budgets')
    .set({ blocked: false })
    .where('id', '=', identityKey(identity)!)
    .execute();
  await database
    .updateTable('notion_read_budgets')
    .set({ blocked: false })
    .where('id', '=', 'credential/' + secretVersion(token))
    .execute();
  return probe;
}

export async function notionReadStatus(connectionId: string, secret: string) {
  const identity = await readConnectionIdentity(connectionId, secret);
  const ids = [
    'installation',
    identityKey(identity) ?? 'workspace/unknown',
    'workspace/' + (identity?.external_workspace_id ?? 'unknown'),
    'workspace/' + (identity?.external_workspace_id ?? 'unknown') + '/query',
  ];
  const rows = await database
    .selectFrom('notion_read_budgets')
    .select(['blocked', 'next_at'])
    .where('id', 'in', ids)
    .execute();
  return {
    identityVerified: !!identity && !!externalIdentity(identity),
    restricted: rows.some((row) => row.blocked),
    retryAt: new Date(
      Math.max(0, ...rows.map((row) => row.next_at.getTime()))
    ).toISOString(),
  };
}
