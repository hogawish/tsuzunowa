import { generateId, IdType } from '@colanode/core';
import { createRedisClient, redis } from '@colanode/server/data/redis';
import { config } from '@colanode/server/lib/config';
import { createLogger } from '@colanode/server/lib/logger';
import { Event } from '@colanode/server/types/events';

const logger = createLogger('server:event-bus');

/** While nothing can arrive, everything is read again this often. */
const CUT_OFF_MS = 30_000;
const RETRY_MS = 1_000;

export interface Subscription {
  id: string;
  callback: (event: Event) => void;
}

export interface EventBus {
  subscribe(callback: (event: Event) => void): string;
  unsubscribe(subscriptionId: string): void;
  publish(event: Event): void;
}

export type DistributedEventEnvelope = {
  event: Event;
  hostId: string;
};

/**
 * Servers of a cluster tell each other about changes through Redis, which
 * keeps nothing for a server that is not connected. What was sent meanwhile is
 * lost, so each end makes up for its own losses with `events.missed`: a server
 * that could not listen gives it to its own subscribers, and one that could not
 * send gives it to the other servers.
 */
export class EventBusService {
  private readonly subscriptions: Map<string, Subscription>;
  private readonly hostId: string;
  private subscriberId = 0;
  private initialized = false;
  /** Another server has not been told of something that happened here. */
  private unsent = false;
  private sending = 0;
  private cutOff?: ReturnType<typeof setInterval>;

  public constructor() {
    this.subscriptions = new Map<string, Subscription>();
    this.hostId = generateId(IdType.Host);
  }

  public async init() {
    if (this.initialized) {
      return;
    }

    this.initialized = true;

    if (config.mode === 'standalone') {
      return;
    }

    redis.on('ready', () => this.sendUnsent());

    const client = createRedisClient('events');
    client.on('error', () => {
      this.cutOff ??= setInterval(
        () => this.processEvent({ type: 'events.missed' }),
        CUT_OFF_MS
      ).unref();
    });
    await client.connect();
    await client.subscribe(config.redis.eventsChannel, (message) => {
      const envelope = JSON.parse(message) as DistributedEventEnvelope;
      if (envelope.hostId === this.hostId) {
        return;
      }

      this.processEvent(envelope.event);
    });
    // The client has subscribed again by the time that it is ready.
    const listening = () => {
      clearInterval(this.cutOff);
      this.cutOff = undefined;
      this.processEvent({ type: 'events.missed' });
    };
    client.on('ready', listening);
    // People can be connected before this server listens.
    listening();
  }

  public subscribe(callback: (event: Event) => void): string {
    const id = (this.subscriberId++).toLocaleString();
    this.subscriptions.set(id, {
      callback,
      id,
    });
    return id;
  }

  public unsubscribe(subscriptionId: string) {
    if (!this.subscriptions.has(subscriptionId)) return;

    this.subscriptions.delete(subscriptionId);
  }

  public publish(event: Event) {
    this.processEvent(event);

    if (config.mode === 'standalone') {
      return;
    }

    void this.send(event);
  }

  /** Whether the other servers were told of everything, waiting if needed. */
  public async flush(timeout: number): Promise<boolean> {
    const deadline = Date.now() + timeout;
    while (this.unsent || this.sending > 0) {
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return true;
  }

  private async send(event: Event) {
    // The client would keep it until there is a connection, and so would keep
    // all of them. One that says that there were some is enough.
    if (!redis.isReady) {
      this.unsent = true;
      return;
    }
    this.sending++;
    try {
      await redis.publish(
        config.redis.eventsChannel,
        JSON.stringify({ event, hostId: this.hostId })
      );
    } catch (error) {
      if (!this.unsent)
        logger.warn(
          { reason: error instanceof Error ? error.message : undefined },
          'Could not tell the other servers about a change'
        );
      this.unsent = true;
      setTimeout(() => this.sendUnsent(), RETRY_MS).unref();
    } finally {
      this.sending--;
    }
  }

  private sendUnsent() {
    if (!this.unsent || !redis.isReady) return;
    this.unsent = false;
    void this.send({ type: 'events.missed' });
  }

  private processEvent(event: Event) {
    this.subscriptions.forEach((subscription) => {
      subscription.callback(event);
    });
  }
}

export const eventBus = new EventBusService();
