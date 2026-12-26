import { type Kysely, Migrator, sql } from 'kysely';

import { workspaceDatabaseMigrations } from './migrations';
import type { WorkspaceDatabaseSchema } from './schema';

/** Makes a workspace database that was just opened ready for use. */
export const migrateWorkspaceDatabase = async (
  database: Kysely<WorkspaceDatabaseSchema>
): Promise<void> => {
  // SQLite only marks the space of a deleted row as free, which leaves its text
  // readable in the file. This overwrites it. The setting belongs to the
  // connection, and comes first so that it covers what migrations remove.
  await sql`pragma secure_delete = on`.execute(database);

  const migrator = new Migrator({
    db: database,
    provider: {
      getMigrations: () => Promise.resolve(workspaceDatabaseMigrations),
    },
  });

  const { error } = await migrator.migrateToLatest();
  if (error) throw error;
};
