import { AsyncLocalStorage } from 'node:async_hooks';

import {
  PostgresDialect,
  PostgresDriver,
  type DatabaseConnection,
  type PostgresDialectConfig,
} from 'kysely';

export const nodeTimingEnabled = process.env.TSUZUNOWA_NODE_TIMING === '1';

type Stage =
  | 'groupRoles'
  | 'existing'
  | 'decode'
  | 'writePolicy'
  | 'ancestors'
  | 'authorize'
  | 'transactionStart'
  | 'encode'
  | 'insertUpdate'
  | 'insertNode'
  | 'transactionEnd'
  | 'publish'
  | 'acquire'
  | 'commit';

// One collector per request, never keyed by node, user, or workspace.
export class NodeCreateTiming {
  readonly stages: Partial<Record<Stage, { count: number; ms: number }>> = {};

  record(stage: Stage, ms: number) {
    const row = (this.stages[stage] ??= { count: 0, ms: 0 });
    row.count++;
    row.ms += ms;
  }

  // Each create has its own clock. A rejection ends the sequence early.
  laps() {
    let start = performance.now();
    return (stage: Stage) => {
      const end = performance.now();
      this.record(stage, end - start);
      start = end;
    };
  }
}

export const nodeTiming = new AsyncLocalStorage<NodeCreateTiming>();

// Measure the driver's actual acquisition and COMMIT calls. These are nested
// inside the application stages and must not be added to them.
class TimingDriver extends PostgresDriver {
  override acquireConnection() {
    const timing = nodeTiming.getStore();
    if (!timing) return super.acquireConnection();
    const start = performance.now();
    return super
      .acquireConnection()
      .finally(() => timing.record('acquire', performance.now() - start));
  }

  override commitTransaction(connection: DatabaseConnection) {
    const timing = nodeTiming.getStore();
    if (!timing) return super.commitTransaction(connection);
    const start = performance.now();
    return super
      .commitTransaction(connection)
      .finally(() => timing.record('commit', performance.now() - start));
  }
}

class NodeTimingDialect extends PostgresDialect {
  constructor(private readonly options: PostgresDialectConfig) {
    super(options);
  }

  override createDriver() {
    return new TimingDriver(this.options);
  }
}

export function nodeCreateDialect(options: PostgresDialectConfig) {
  return nodeTimingEnabled
    ? new NodeTimingDialect(options)
    : new PostgresDialect(options);
}
