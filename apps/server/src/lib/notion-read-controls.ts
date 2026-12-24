import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import { sql, type Kysely, type Transaction } from 'kysely';

import {
  createNotionApi,
  NotionRateError,
  type RateAdvice,
} from '@colanode/notion-migration/notion-api';
import { createNotionPageWriter } from '@colanode/notion-migration/page-writer';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';

export const secretVersion = (secret: string) =>
  createHash('sha256').update(secret).digest('hex');
export const credentialKey = (token: string) =>
  'credential/' + secretVersion(token);
type Identity = {
  bot_id: string | null;
  external_workspace_id: string | null;
  credential_key?: string | null;
};
export function controlledNotionPageWriter(
  token: string,
  identity: Identity,
  authorize: () => Promise<void>
) {
  return createNotionPageWriter(token, {
    beforeRequest: async (path) => {
      await authorize();
      await acquireNotionRead(keysFor(token, identity, path).all);
      await authorize();
    },
    onRateLimit: async (advice, path) => {
      await noteNotionRate(keysFor(token, identity, path), advice);
    },
  });
}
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
  const credential = credentialKey(token);
  const connection = identityKey(identity) ?? credential;
  const workspace = identity?.external_workspace_id
    ? 'workspace/' + identity.external_workspace_id
    : 'workspace/unknown';
  // The installation fallback also bounds unknown legacy/PAT identities and
  // registration probes. Plan-independent 350ms spacing stays below 180/min.
  return {
    credential,
    connection,
    workspace,
    endpoint: workspace + '/' + endpoint(path),
    all: [
      ...new Set([
        'installation',
        credential,
        connection,
        workspace,
        workspace + '/' + endpoint(path),
      ]),
    ].sort(),
  };
};

export async function acquireNotionRead(
  keys: string[],
  db: Kysely<DatabaseSchema> = database,
  probe?: { id: string; keys: string[] }
) {
  const started = Date.now();
  for (;;) {
    const reservation = await db.transaction().execute(async (tx) => {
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
      if (rows.some((row) => row.blocked && !probe?.keys.includes(row.id)))
        throw new NotionRateError(true, 0);
      const competing = rows.find(
        (row) =>
          probe?.keys.includes(row.id) &&
          row.probe_id &&
          row.probe_until &&
          row.probe_until.getTime() > Date.now()
      );
      if (competing)
        throw new NotionRateError(false, competing.probe_until!.getTime());
      const next = Math.max(
        Date.now(),
        ...rows.map((row) => row.next_at.getTime())
      );
      if (next > Date.now()) return { due: next };
      await tx
        .updateTable('notion_read_budgets')
        .set({ next_at: new Date(Date.now() + 350) })
        .where('id', 'in', keys)
        .execute();
      if (probe)
        await tx
          .updateTable('notion_read_budgets')
          .set({
            probe_id: probe.id,
            probe_until: new Date(Date.now() + 35000),
          })
          .where('id', 'in', probe.keys)
          .execute();
      return {
        due: 0,
        versions: Object.fromEntries(
          rows
            .filter((row) => probe?.keys.includes(row.id))
            .map((row) => [row.id, row.version])
        ),
      };
    });
    const due = reservation.due;
    if (!due) return reservation.versions;
    if (due - Date.now() > 1000 || Date.now() - started > 1500)
      throw new NotionRateError(false, due);
    await delay(Math.max(1, due - Date.now()));
  }
}

export async function noteNotionRate(
  keys: ReturnType<typeof keysFor>,
  advice: RateAdvice
) {
  const ids = [
    ...new Set(
      advice.blocked ? [keys.connection, keys.credential] : [keys[advice.scope]]
    ),
  ].sort();
  await database.transaction().execute(async (tx) => {
    for (const id of ids)
      await tx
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
            version: sql`notion_read_budgets.version + 1`,
          })
        )
        .execute();
  });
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

function parseIdentity(
  value: { id?: string; type?: string; bot?: { workspace_id?: string } },
  token: string
) {
  const uuid =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (
    !uuid.test(value?.id ?? '') ||
    !['bot', 'person'].includes(value?.type ?? '')
  )
    throw Error('connection-unavailable');
  return {
    credential_key: credentialKey(token),
    bot_id:
      value?.type === 'bot' && uuid.test(value.id!)
        ? value.id!.toLowerCase().replaceAll('-', '')
        : null,
    external_workspace_id:
      value?.type === 'bot' && uuid.test(value.bot?.workspace_id ?? '')
        ? value.bot!.workspace_id!.toLowerCase().replaceAll('-', '')
        : null,
  } satisfies Identity;
}

async function knownCredentialIdentity(token: string) {
  return database
    .selectFrom('notion_connection_identities')
    .select(['bot_id', 'external_workspace_id', 'credential_key'])
    .where('credential_key', '=', credentialKey(token))
    .executeTakeFirst();
}
export async function probeNotionIdentity(token: string) {
  const identity = await knownCredentialIdentity(token);
  return parseIdentity(
    await controlledNotionApi(token, identity).get('/users/me'),
    token
  );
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
    .where('id', 'in', [
      key,
      ...(identity.credential_key ? [identity.credential_key] : []),
    ])
    .orderBy('id');
  const status = await (lock ? query.forShare() : query).execute();
  if (status.some((row) => row.blocked)) throw new NotionRateError(true, 0);
}

// Only an explicit administrator revalidation invokes this operation. Enabling
// a connection or a target never clears a provider restriction.
export async function revalidateNotionIdentity(
  token: string,
  identity?: Identity,
  authorize?: (
    tx: Transaction<DatabaseSchema>,
    identity: Identity
  ) => Promise<void>
) {
  const known = identity ?? (await knownCredentialIdentity(token));
  const keys = keysFor(token, known, '/users/me');
  const reservation = {
    id: randomUUID(),
    keys: [...new Set([keys.connection, keys.credential])].sort(),
  };
  let versions: Record<string, number> | undefined;
  try {
    const api = createNotionApi(token, {
      beforeRequest: async () => {
        versions = await acquireNotionRead(keys.all, database, reservation);
      },
      onRateLimit: async (advice) => {
        await noteNotionRate(keys, advice);
        throw new NotionRateError(advice.blocked, advice.retryAt, advice.scope);
      },
    });
    const probe = parseIdentity(await api.get('/users/me'), token);
    if (
      (known?.bot_id && probe.bot_id !== known.bot_id) ||
      (known?.external_workspace_id &&
        probe.external_workspace_id !== known.external_workspace_id)
    )
      throw Error('connection-unavailable');
    await database.transaction().execute(async (tx) => {
      await authorize?.(tx, probe);
      const rows = await tx
        .selectFrom('notion_read_budgets')
        .selectAll()
        .where('id', 'in', reservation.keys)
        .orderBy('id')
        .forUpdate()
        .execute();
      if (
        rows.length !== reservation.keys.length ||
        rows.some(
          (row) =>
            row.probe_id !== reservation.id ||
            row.version !== versions?.[row.id]
        )
      )
        throw Error('connection-revalidation-changed');
      // A newly discovered bot was not reserved before the probe: never clear
      // that bot's saved restriction here. Persist its identity; a later explicit
      // revalidation can reserve and verify it, without opening source access.
      await tx
        .updateTable('notion_read_budgets')
        .set({ blocked: false })
        .where('id', 'in', reservation.keys)
        .execute();
    });
    return probe;
  } finally {
    await database
      .updateTable('notion_read_budgets')
      .set({ probe_id: null, probe_until: null })
      .where('probe_id', '=', reservation.id)
      .execute();
  }
}

export async function notionReadStatus(
  connectionId: string,
  secret: string,
  credential?: string
) {
  const identity = await readConnectionIdentity(connectionId, secret);
  const ids = [
    ...(credential
      ? [credential]
      : identity?.credential_key
        ? [identity.credential_key]
        : []),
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
