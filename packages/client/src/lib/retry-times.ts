import { sql, type Kysely } from 'kysely';

import type { AppDatabaseSchema } from '@colanode/client/databases/app/schema';
import { reconnectDelay } from '@colanode/client/lib/reconnect-delay';

const key = 'retry.at';

/**
 * Until when a server asked for no new request. It only ever moves on. Answers
 * can overtake each other, and none of them takes back what another one asked.
 */
export class RetryTime {
  private until = 0;

  /** `keep` stores the time for the next tab. It handles its own errors. */
  constructor(private readonly keep: (until: number) => void) {}

  public get at(): number {
    return this.until;
  }

  public get isWaiting(): boolean {
    return Date.now() < this.until;
  }

  /** Goes on with a wait from before this tab was in charge. */
  public restore(until: number): void {
    this.until = Math.max(this.until, until);
  }

  public waitFor(wait: number): void {
    // Not exactly then, or the clients that were sent away together would
    // come back together.
    const until = Date.now() + wait + reconnectDelay(0);
    if (until <= this.until) return;
    this.until = until;
    this.keep(until);
  }
}

/**
 * Until when a server asked for no new request. It is stored, as the next tab
 * that takes over, or the page after a reload, has to wait for it as well.
 */
export const readRetryTime = async (
  database: Kysely<AppDatabaseSchema>,
  namespace: string
): Promise<number> => {
  const row = await database
    .selectFrom('metadata')
    .select('value')
    .where('namespace', '=', namespace)
    .where('key', '=', key)
    .executeTakeFirst();
  return Number(row?.value) || 0;
};

/** A later time that is already stored stays. */
export const keepRetryTime = async (
  database: Kysely<AppDatabaseSchema>,
  namespace: string,
  until: number
): Promise<void> => {
  const now = new Date().toISOString();
  await database
    .insertInto('metadata')
    .values({ namespace, key, value: String(until), created_at: now })
    .onConflict((conflict) =>
      conflict
        .columns(['namespace', 'key'])
        .doUpdateSet({ value: String(until), updated_at: now })
        .where(sql`cast(metadata.value as integer)`, '<', until)
    )
    .execute();
};
