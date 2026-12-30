// Added in the Tsuzunowa fork.
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import { Kysely, Migrator, SqliteDialect } from 'kysely';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { WorkspaceDatabaseSchema } from '../src/databases/workspace';
import { workspaceDatabaseMigrations } from '../src/databases/workspace/migrations';
import { RecordSearchQueryHandler } from '../src/handlers/queries/records/record-search';
import type { AppService } from '../src/services/app-service';

let sqlite: DatabaseSync;
let db: Kysely<WorkspaceDatabaseSchema>;
let handler: RecordSearchQueryHandler;
let statements: string[];

const add = (
  id: string,
  name: string,
  { type = 'record', databaseId = 'db' } = {}
) =>
  sqlite
    .prepare(
      `INSERT INTO nodes (id, root_id, local_revision, server_revision,
        attributes, created_at, created_by)
       VALUES (?, 'space', 1, 1, ?, '2026-01-01', 'user')`
    )
    .run(
      id,
      JSON.stringify({
        type,
        parentId: databaseId,
        databaseId,
        name,
        fields: {},
      })
    );

const search = async (searchQuery: string, exclude?: string[]) =>
  (
    await handler.handleQuery({
      type: 'record.search',
      userId: 'user',
      databaseId: 'db',
      searchQuery,
      exclude,
    })
  ).map(({ id }) => id);

// The real tables, so that a query naming a missing one fails here too.
beforeEach(async () => {
  sqlite = new DatabaseSync(':memory:');
  statements = [];
  db = new Kysely<WorkspaceDatabaseSchema>({
    log: ({ query }) => statements.push(query.sql),
    dialect: new SqliteDialect({
      database: {
        prepare(sql) {
          const statement = sqlite.prepare(sql);
          return {
            reader: statement.columns().length > 0,
            run: (values) => statement.run(...(values as SQLInputValue[])),
            all: (values) => statement.all(...(values as SQLInputValue[])),
            iterate: (values) =>
              statement.iterate(...(values as SQLInputValue[])),
          };
        },
        close: () => sqlite.close(),
      },
    }),
  });
  const { error } = await new Migrator({
    db,
    provider: { getMigrations: async () => workspaceDatabaseMigrations },
  }).migrateToLatest();
  if (error) throw error;

  handler = new RecordSearchQueryHandler({
    getWorkspace: () => ({ database: db }),
  } as unknown as AppService);

  add('inside', 'Our plan');
  add('spring', 'Plan for spring');
  add('autumn', 'PLAN for autumn');
  add('percent', '100% done');
  add('hundred', '1000 done');
  add('underscore', 'shot_010');
  add('dash', 'shot-010');
  add('backslash', 'a\\b');
  add('japanese', '週次の定例会議');
  add('unnamed', '');
  add('elsewhere', 'Plan elsewhere', { databaseId: 'other' });
  add('view', 'Plan view', { type: 'database_view' });
});

afterEach(() => db.destroy());

describe('record search', () => {
  it('finds rows of the database whatever the case, first those that start with the text', async () => {
    expect(await search('plan')).toEqual(['autumn', 'spring', 'inside']);
    expect(await search('PLAN')).toEqual(['autumn', 'spring', 'inside']);
  });

  it('finds text inside a Japanese name', async () => {
    expect(await search('定例')).toEqual(['japanese']);
  });

  it('reads wildcards and quotes as plain characters', async () => {
    expect(await search('0%')).toEqual(['percent']);
    expect(await search('t_0')).toEqual(['underscore']);
    expect(await search('a\\')).toEqual(['backslash']);
    expect(await search('"')).toEqual([]);
    expect(await search("'")).toEqual([]);
  });

  it('leaves out the given rows', async () => {
    expect(await search('plan', ['spring'])).toEqual(['autumn', 'inside']);
    expect(await search('plan', [])).toHaveLength(3);
  });

  it('offers a row without a name only until something is typed', async () => {
    expect(await search('')).toContain('unnamed');
    expect(await search('', ['unnamed'])).not.toContain('unnamed');
    expect(await search('o')).not.toContain('unnamed');
  });

  it('reads only the rows of the database, through the index', async () => {
    await search('plan', ['spring']);
    const sql = statements.at(-1)!;
    const plan = sqlite
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...Array.from(sql.matchAll(/\?/g), () => 'x'))
      .map(({ detail }) => detail);
    expect(plan[0]).toMatch(
      /SEARCH .*nodes_parent_id_type_index \(parent_id=\? AND type=\?\)/
    );
  });
});
