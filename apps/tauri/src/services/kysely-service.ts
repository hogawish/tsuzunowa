import {
  CompiledQuery,
  type DatabaseConnection,
  type Dialect,
  type Driver,
  Kysely,
  type QueryResult,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
} from 'kysely';

import { KyselyBuildOptions, KyselyService } from '@colanode/client/services';
import {
  decodeBytes,
  encodeBytes,
  Invoke,
} from '@colanode/tauri/services/host';

export class TauriKyselyService implements KyselyService {
  constructor(private readonly invoke: Invoke) {}

  public build<T>(options: KyselyBuildOptions): Kysely<T> {
    const dialect: Dialect = {
      createAdapter: () => new SqliteAdapter(),
      createDriver: () => new TauriDriver(this.invoke, options),
      createIntrospector: (db) => new SqliteIntrospector(db),
      createQueryCompiler: () => new SqliteQueryCompiler(),
    };
    return new Kysely<T>({ dialect });
  }

  public async delete(path: string): Promise<void> {
    for (const suffix of ['-wal', '-shm', ''])
      await this.invoke('file_delete', { path: path + suffix });
  }
}

/** One connection, handed to one user at a time, as SQLite expects. */
class TauriDriver implements Driver {
  private connection?: TauriConnection;
  private readonly waiting: (() => void)[] = [];
  private busy = false;

  constructor(
    private readonly invoke: Invoke,
    private readonly options: KyselyBuildOptions
  ) {}

  public async init(): Promise<void> {
    const { path, readonly = false } = this.options;
    const id = await this.invoke<number>('database_open', { path, readonly });
    this.connection = new TauriConnection(this.invoke, id);
  }

  public async acquireConnection(): Promise<DatabaseConnection> {
    if (this.busy) await new Promise<void>((next) => this.waiting.push(next));
    this.busy = true;
    return this.connection!;
  }

  public async releaseConnection(): Promise<void> {
    const next = this.waiting.shift();
    // Stays busy when handed on, so nobody can step in between.
    if (next) next();
    else this.busy = false;
  }

  public async beginTransaction(connection: DatabaseConnection): Promise<void> {
    await connection.executeQuery(CompiledQuery.raw('begin'));
  }

  public async commitTransaction(
    connection: DatabaseConnection
  ): Promise<void> {
    await connection.executeQuery(CompiledQuery.raw('commit'));
  }

  public async rollbackTransaction(
    connection: DatabaseConnection
  ): Promise<void> {
    await connection.executeQuery(CompiledQuery.raw('rollback'));
  }

  public async destroy(): Promise<void> {
    const id = this.connection?.id;
    if (id !== undefined) await this.invoke('database_close', { id });
  }
}

type Answer = {
  columns: string[];
  rows: unknown[][];
  changes: number;
  lastInsertRowid: number;
};

class TauriConnection implements DatabaseConnection {
  constructor(
    private readonly invoke: Invoke,
    public readonly id: number
  ) {}

  public async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
    const answer = await this.invoke<Answer>('database_query', {
      id: this.id,
      sql: query.sql,
      params: query.parameters.map(encodeValue),
    });
    return {
      rows: answer.rows.map((row) => {
        const entries = answer.columns.map((column, index) => [
          column,
          decodeValue(row[index]),
        ]);
        return Object.fromEntries(entries) as R;
      }),
      numAffectedRows: BigInt(answer.changes),
      insertId: BigInt(answer.lastInsertRowid),
    };
  }

  // eslint-disable-next-line require-yield
  public async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
    throw new Error('Streaming a query is not supported.');
  }
}

const encodeValue = (value: unknown): unknown => {
  if (value === undefined) return null;
  if (typeof value === 'bigint') return Number(value);
  if (value instanceof Uint8Array) return { $bytes: encodeBytes(value) };
  return value;
};

const decodeValue = (value: unknown): unknown =>
  value !== null && typeof value === 'object'
    ? decodeBytes((value as { $bytes: string }).$bytes)
    : value;
