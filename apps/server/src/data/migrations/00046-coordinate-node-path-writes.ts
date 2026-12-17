import { sql, type Migration } from 'kysely';

const setPathFunctions = async (
  db: Parameters<Migration['up']>[0],
  coordinated: boolean
) => {
  // The root self-path is stable for the life of the root. Shared locks let
  // ordinary writes within a Space proceed together while a repair takes it
  // exclusively. Acquire the lock in a separate statement before reading paths.
  const lockRoot = coordinated
    ? sql`
    IF NEW.id <> NEW.root_id THEN
      PERFORM 1 FROM node_paths
      WHERE ancestor_id = NEW.root_id AND descendant_id = NEW.root_id
        AND workspace_id = NEW.workspace_id
      FOR SHARE;
    END IF;
  `
    : sql``;

  await sql`
    CREATE OR REPLACE FUNCTION fn_insert_node_path() RETURNS TRIGGER AS $$
    BEGIN
      ${lockRoot}
      INSERT INTO node_paths (ancestor_id, descendant_id, workspace_id, level)
      VALUES (NEW.id, NEW.id, NEW.workspace_id, 0);

      INSERT INTO node_paths (ancestor_id, descendant_id, workspace_id, level)
      SELECT ancestor_id, NEW.id, NEW.workspace_id, level + 1
      FROM node_paths
      WHERE descendant_id = NEW.parent_id AND ancestor_id <> NEW.id;

      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;

    CREATE OR REPLACE FUNCTION fn_update_node_path() RETURNS TRIGGER AS $$
    BEGIN
      IF OLD.parent_id IS DISTINCT FROM NEW.parent_id THEN
        ${lockRoot}
        DELETE FROM node_paths
        WHERE descendant_id = NEW.id AND ancestor_id <> NEW.id;

        INSERT INTO node_paths (ancestor_id, descendant_id, workspace_id, level)
        SELECT ancestor_id, NEW.id, NEW.workspace_id, level + 1
        FROM node_paths
        WHERE descendant_id = NEW.parent_id AND ancestor_id <> NEW.id;
      END IF;

      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
  `.execute(db);
};

export const coordinateNodePathWrites: Migration = {
  up: (db) => setPathFunctions(db, true),
  down: (db) => setPathFunctions(db, false),
};
