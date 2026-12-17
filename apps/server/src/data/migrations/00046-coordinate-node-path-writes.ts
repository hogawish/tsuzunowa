import { sql, type Migration } from 'kysely';

const lockRootFence = sql`
  PERFORM 1 FROM node_paths
  WHERE ancestor_id = NEW.root_id AND descendant_id = NEW.root_id
    AND workspace_id = NEW.workspace_id
  FOR SHARE;
`;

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
      ${lockRootFence}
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
  async up(db) {
    await setPathFunctions(db, true);
    // A write waiting for a repair must reserve its revision after the repair
    // commits. Reserving it first can put the write behind the sync cursor.
    await sql`
      CREATE FUNCTION fn_assign_node_insert_revision() RETURNS TRIGGER AS $$
      BEGIN
        ${lockRootFence}
        IF NEW.revision IS NULL THEN
          NEW.revision = nextval('node_updates_revision_sequence');
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;

      ALTER TABLE node_updates ALTER COLUMN revision DROP DEFAULT;

      CREATE TRIGGER trg_assign_node_insert_revision
      BEFORE INSERT ON node_updates
      FOR EACH ROW
      EXECUTE FUNCTION fn_assign_node_insert_revision();
    `.execute(db);
  },
  async down(db) {
    await sql`
      ALTER TABLE node_updates ALTER COLUMN revision
        SET DEFAULT nextval('node_updates_revision_sequence');
      DROP TRIGGER trg_assign_node_insert_revision ON node_updates;
      DROP FUNCTION fn_assign_node_insert_revision();
    `.execute(db);
    await setPathFunctions(db, false);
  },
};
