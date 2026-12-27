import type { Server } from 'node:http';
import type { Socket } from 'node:net';
import { performance } from 'node:perf_hooks';

import { serverMeasures } from '@colanode/core';

import type { Reading } from './sources';

/** A counter that had nothing to be compared with has no amount. */
export const restarted = 'restart';

export type ReadingRow = {
  at: string;
  /** When this server process started, which sets its counters to zero. */
  startedAt: string;
  /** Since the reading before this one. Null for the first. */
  seconds: number | null;
  /** Null is a value that could not be read, which is not zero. */
  measured: Record<string, number | null | typeof restarted>;
};

// An hour and more. A database that comes back gets what it missed.
const mostWaiting = 200;

/** Keeps each reading as it was, until it is written. */
export class Readings {
  private last?: { clock: number; counters: Record<string, number> };
  private rows: ReadingRow[] = [];

  constructor(private readonly startedAt = new Date()) {}

  add(
    measures: string[],
    { levels, counters }: Pick<Reading, 'levels' | 'counters'>,
    at = new Date(),
    clock = performance.now()
  ) {
    const before = this.last;
    const measured: ReadingRow['measured'] = {};
    for (const id of measures) {
      if (!serverMeasures[id]!.counter) {
        measured[id] = levels[id] ?? null;
        continue;
      }
      const value = counters[id];
      const previous = before?.counters[id];
      measured[id] =
        value === undefined
          ? null
          : previous === undefined || value < previous
            ? restarted
            : value - previous;
    }
    this.last = { clock, counters };
    this.rows.push({
      at: at.toISOString(),
      startedAt: this.startedAt.toISOString(),
      seconds: before ? (clock - before.clock) / 1000 : null,
      measured,
    });
  }

  drain() {
    return this.rows.splice(0);
  }

  /** Puts back what could not be written. The oldest are given up first. */
  restore(rows: ReadingRow[]) {
    this.rows = [...rows, ...this.rows].slice(-mostWaiting);
  }
}

/** Database queries of the application, except those of this feature. */
export class QueryCounter {
  private queries = 0;
  private micros = 0;
  private longest: number | undefined;

  readonly record = (event: {
    query: { sql: string };
    queryDurationMillis: number;
  }) => {
    if (event.query.sql.includes('/* usage */')) return;
    this.queries++;
    this.micros += Math.round(event.queryDurationMillis * 1000);
    this.longest = Math.max(this.longest ?? 0, event.queryDurationMillis);
  };

  read(): Pick<Reading, 'levels' | 'counters'> {
    const { longest } = this;
    this.longest = undefined;
    return {
      levels: longest === undefined ? {} : { 'query.longest': longest },
      counters: { queries: this.queries, 'query.time': this.micros },
    };
  }
}
export const queryCounter = new QueryCounter();

/**
 * Bytes on the connections that this server accepted. Its own connections to
 * the database and to storage are not among them, unlike in the counters of
 * the container.
 */
export const countAccepted = (server: Server) => {
  const open = new Set<Socket>();
  const closed = { received: 0, sent: 0 };
  server.on('connection', (socket: Socket) => {
    open.add(socket);
    socket.once('close', () => {
      open.delete(socket);
      closed.received += socket.bytesRead;
      closed.sent += socket.bytesWritten;
    });
  });
  return (): Record<string, number> => {
    let { received, sent } = closed;
    for (const socket of open) {
      received += socket.bytesRead;
      sent += socket.bytesWritten;
    }
    return { 'traffic.received': received, 'traffic.sent': sent };
  };
};
