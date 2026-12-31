import { randomUUID } from 'node:crypto';

import type { IpRestrictionState } from '@colanode/core';
import { redis } from '@colanode/server/data/redis';
import { config } from '@colanode/server/lib/config';
import { eventBus } from '@colanode/server/lib/event-bus';
import {
  type AddressMatcher,
  createMatcher,
} from '@colanode/server/lib/ip-restriction/addresses';
import {
  effectiveState,
  isExpired,
  isSuspendedByConfiguration,
  putBackIfExpired,
  readIpRestriction,
  recordSuspension,
} from '@colanode/server/lib/ip-restriction/settings';
import { createLogger } from '@colanode/server/lib/logger';

const RELOAD_MS = 5_000;
const MAX_AGE_MS = 30_000;
const LOG_MS = 60_000;
const MAX_LOGGED_ADDRESSES = 1_000;
const SERVERS_KEY = 'ip-restriction:servers';

const logger = createLogger('server:service:ip-restriction');

/** `unknown` means that the setting could not be read recently enough. */
export type IpVerdict = 'allowed' | 'refused' | 'unknown';

type Rule = { enabled: boolean; matches: AddressMatcher };

type Loaded = {
  rule: Rule;
  /** What applies from `at` on, unless a confirmation is loaded before. */
  fallback?: { rule: Rule; at: number };
  readAt: number;
};

const toRule = ({ enabled, ranges }: IpRestrictionState): Rule => ({
  enabled,
  matches: createMatcher(ranges.map((range) => range.cidr)),
});

/**
 * Holds the setting in memory, so that a request never waits for the database.
 * It is read again every few seconds and whenever a server reports a change.
 */
export class IpRestrictionService {
  private readonly serverId = randomUUID();
  private readonly listeners: (() => void)[] = [];
  private loaded?: Loaded;
  private reads = 0;
  private appliedRead = 0;
  private users = 0;
  private stopTimers?: () => void;
  private readonly refused = new Map<string, number>();

  /** The listener runs each time the setting was read. */
  public onApplied(listener: () => void) {
    this.listeners.push(listener);
  }

  public async start() {
    if (this.users++ === 0) {
      let reading = false;
      const reload = setInterval(() => {
        if (reading) return;
        reading = true;
        // A database that does not answer must not stop later attempts.
        const giveUp = new Promise<void>((resolve) =>
          setTimeout(resolve, RELOAD_MS).unref()
        );
        void Promise.race([this.reload(), giveUp]).finally(() => {
          reading = false;
        });
      }, RELOAD_MS);
      const log = setInterval(() => this.logRefused(), LOG_MS);
      const subscription = eventBus.subscribe((event) => {
        if (
          event.type === 'ip-restriction.updated' ||
          event.type === 'events.missed'
        )
          void this.reload();
      });
      reload.unref();
      log.unref();
      this.stopTimers = () => {
        clearInterval(reload);
        clearInterval(log);
        eventBus.unsubscribe(subscription);
        this.logRefused();
      };
      await recordSuspension().catch((error: unknown) =>
        logger.warn(error, 'Could not record the state of the IP restriction')
      );
      if (isSuspendedByConfiguration())
        logger.warn('The IP restriction is turned off in the configuration.');
    }
    await this.reload();
    if (this.loaded?.rule.enabled && !config.trustedProxies)
      logger.error(
        'The IP restriction is on, but trustedProxies is not configured, so visitor addresses cannot be relied on and everyone is refused. Set trustedProxies, or set administration.ipRestriction to "off".'
      );
  }

  public stop() {
    if (--this.users > 0) return;
    this.stopTimers?.();
    this.stopTimers = undefined;
  }

  /** Never rejects. The last setting stays in use when it cannot be read. */
  public async reload(): Promise<void> {
    const read = ++this.reads;
    const readAt = performance.now();
    try {
      const stored = await readIpRestriction();
      // Reads can finish out of order. One that started later knows more.
      if (read < this.appliedRead) return;
      this.appliedRead = read;
      const waiting = stored.confirm_in_ms !== null && !isExpired(stored);
      this.loaded = {
        rule: toRule(effectiveState(stored)),
        fallback:
          waiting && stored.previous
            ? {
                rule: toRule(stored.previous),
                at: performance.now() + stored.confirm_in_ms!,
              }
            : undefined,
        readAt,
      };
      for (const listener of this.listeners) listener();
      if (isExpired(stored)) {
        const putBack = await putBackIfExpired();
        if (putBack) eventBus.publish({ type: 'ip-restriction.updated' });
      }
      if (config.mode === 'cluster')
        await redis.hSet(
          SERVERS_KEY,
          this.serverId,
          JSON.stringify({ version: stored.version, at: Date.now() })
        );
    } catch (error) {
      logger.warn(error, 'Could not read the IP restriction');
    }
  }

  /** Expects an address from `normalizeAddress`. */
  public check(address: string | null): IpVerdict {
    if (isSuspendedByConfiguration()) return 'allowed';
    if (!this.loaded) return 'unknown';
    const { fallback, readAt } = this.loaded;
    const now = performance.now();
    const rule =
      fallback && now >= fallback.at ? fallback.rule : this.loaded.rule;
    if (!rule.enabled) return 'allowed';
    if (now - readAt > MAX_AGE_MS) return 'unknown';
    // Without it, visitors could name any address as their own.
    if (!config.trustedProxies) return 'refused';
    return rule.matches(address) ? 'allowed' : 'refused';
  }

  public countRefused(address: string | null) {
    const key = address ?? 'unreadable';
    const known =
      this.refused.has(key) || this.refused.size < MAX_LOGGED_ADDRESSES;
    const counted = known ? key : 'other';
    this.refused.set(counted, (this.refused.get(counted) ?? 0) + 1);
  }

  private logRefused() {
    for (const [ip, requests] of this.refused)
      logger.info({ ip, requests }, 'Refused by the IP restriction');
    this.refused.clear();
  }

  /** How many servers of the cluster still use another version. */
  public async countWaitingServers(version: number): Promise<number> {
    if (config.mode !== 'cluster') return 0;
    const servers = await redis.hGetAll(SERVERS_KEY);
    let waiting = 0;
    for (const [id, value] of Object.entries(servers)) {
      const server = JSON.parse(value) as { version: number; at: number };
      if (Date.now() - server.at > MAX_AGE_MS)
        await redis.hDel(SERVERS_KEY, id);
      else if (server.version !== version) waiting++;
    }
    return waiting;
  }
}

export const ipRestriction = new IpRestrictionService();
