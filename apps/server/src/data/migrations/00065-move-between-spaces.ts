import { sql, type Migration } from 'kysely';

// Taking the root's own path shared lets ordinary writes in a Space go on
// together, and makes them wait for a move that holds it exclusively.
const waitForRoot = sql`
  PERFORM 1 FROM node_paths
  WHERE ancestor_id = NEW.root_id AND descendant_id = NEW.root_id
    AND workspace_id = NEW.workspace_id
  FOR SHARE;
`;

const setInsertPathFunction = async (
  db: Parameters<Migration['up']>[0],
  checksParent: boolean
) => {
  // A child sent for a parent that moved while it waited carries the Space
  // the parent has left. Failing lets the writer look its access up again.
  const checkParent = checksParent
    ? sql`
      IF EXISTS (
        SELECT 1 FROM nodes
        WHERE id = NEW.parent_id AND root_id <> NEW.root_id
          AND workspace_id = NEW.workspace_id
      ) THEN
        RAISE EXCEPTION 'The parent moved to another Space.'
          USING ERRCODE = 'serialization_failure';
      END IF;
    `
    : sql``;
  await sql`
    CREATE OR REPLACE FUNCTION fn_insert_node_path() RETURNS TRIGGER AS $$
    BEGIN
      IF NEW.id <> NEW.root_id THEN
        ${waitForRoot}
        ${checkParent}
      END IF;
      INSERT INTO node_paths (ancestor_id, descendant_id, workspace_id, level)
      VALUES (NEW.id, NEW.id, NEW.workspace_id, 0);

      INSERT INTO node_paths (ancestor_id, descendant_id, workspace_id, level)
      SELECT ancestor_id, NEW.id, NEW.workspace_id, level + 1
      FROM node_paths
      WHERE descendant_id = NEW.parent_id AND ancestor_id <> NEW.id;

      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
  `.execute(db);
};

export const moveBetweenSpaces: Migration = {
  async up(db) {
    // A node leaves a tombstone in every Space it has been moved out of. The
    // revision is the last one a device can have been sent for it there.
    await sql`
      ALTER TABLE node_tombstones ADD COLUMN node_revision bigint;
      ALTER TABLE node_tombstones DROP CONSTRAINT node_tombstones_pkey;
      ALTER TABLE node_tombstones ADD PRIMARY KEY (id, root_id);
    `.execute(db);

    await setInsertPathFunction(db, true);

    // Reserving a revision before a move commits would put the write ahead of
    // everything the move brings along, and devices would skip those rows.
    await sql`
      ALTER TABLE document_updates ALTER COLUMN revision DROP DEFAULT;

      CREATE FUNCTION fn_assign_document_insert_revision() RETURNS TRIGGER AS $$
      BEGIN
        ${waitForRoot}
        IF EXISTS (
          SELECT 1 FROM nodes
          WHERE id = NEW.document_id AND root_id <> NEW.root_id
        ) THEN
          RAISE EXCEPTION 'The document moved to another Space.'
            USING ERRCODE = 'serialization_failure';
        END IF;
        IF NEW.revision IS NULL THEN
          NEW.revision = nextval('document_updates_revision_sequence');
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;

      CREATE TRIGGER trg_assign_document_insert_revision
      BEFORE INSERT ON document_updates
      FOR EACH ROW
      EXECUTE FUNCTION fn_assign_document_insert_revision();
    `.execute(db);

    // A move numbers the updates it brings itself, in the order they were made.
    await sql`
      DROP TRIGGER trg_update_node_update_revision ON node_updates;
      CREATE TRIGGER trg_update_node_update_revision
      BEFORE UPDATE ON node_updates
      FOR EACH ROW
      WHEN (NEW.root_id = OLD.root_id)
      EXECUTE FUNCTION update_node_update_revision();
    `.execute(db);

    // These say only that someone saw or reacted to a node, so they follow it.
    for (const table of ['node_interactions', 'node_reactions'] as const) {
      const name = sql.raw(table);
      const sequence = sql.lit(`${table}_revision_sequence`);
      await sql`
        CREATE FUNCTION fn_place_${name}() RETURNS TRIGGER AS $$
        BEGIN
          ${waitForRoot}
          NEW.root_id = coalesce(
            (SELECT root_id FROM nodes WHERE id = NEW.node_id), NEW.root_id);
          NEW.revision = nextval(${sequence});
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;

        CREATE TRIGGER trg_place_${name}
        BEFORE INSERT ON ${name}
        FOR EACH ROW
        EXECUTE FUNCTION fn_place_${name}();
      `.execute(db);
    }
  },
  async down(db) {
    for (const table of ['node_interactions', 'node_reactions'] as const) {
      const name = sql.raw(table);
      await sql`
        DROP TRIGGER trg_place_${name} ON ${name};
        DROP FUNCTION fn_place_${name}();
      `.execute(db);
    }
    await sql`
      DROP TRIGGER trg_update_node_update_revision ON node_updates;
      CREATE TRIGGER trg_update_node_update_revision
      BEFORE UPDATE ON node_updates
      FOR EACH ROW
      EXECUTE FUNCTION update_node_update_revision();
    `.execute(db);
    await sql`
      DROP TRIGGER trg_assign_document_insert_revision ON document_updates;
      DROP FUNCTION fn_assign_document_insert_revision();
      ALTER TABLE document_updates ALTER COLUMN revision
        SET DEFAULT nextval('document_updates_revision_sequence');
    `.execute(db);
    await setInsertPathFunction(db, false);
    // One row for each node is all the earlier key can hold.
    await sql`
      DELETE FROM node_tombstones older USING node_tombstones newer
      WHERE older.id = newer.id AND older.revision < newer.revision;
      ALTER TABLE node_tombstones DROP CONSTRAINT node_tombstones_pkey;
      ALTER TABLE node_tombstones ADD PRIMARY KEY (id);
      ALTER TABLE node_tombstones DROP COLUMN node_revision;
    `.execute(db);
  },
};
