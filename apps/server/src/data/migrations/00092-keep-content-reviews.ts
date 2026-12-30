import { sql, type Migration } from 'kysely';

/**
 * Keeps the record of who approved a published page after its draft, or the
 * Space it was sent to, is deleted. Foreign keys removed it with either one.
 */
export const keepContentReviews: Migration = {
  async up(db) {
    await sql`ALTER TABLE content_reviews
      DROP CONSTRAINT content_reviews_node_id_fkey,
      DROP CONSTRAINT content_reviews_target_space_id_fkey,
      ADD COLUMN source_deleted_at timestamptz,
      ADD COLUMN target_deleted_at timestamptz`.execute(db);
    await sql`CREATE INDEX content_reviews_target_space_idx
      ON content_reviews (target_space_id)`.execute(db);
    await sql`CREATE INDEX content_reviews_published_node_idx
      ON content_reviews (published_node_id)
      WHERE published_node_id IS NOT NULL`.execute(db);

    // The marks matter because a device chooses the id of what it creates. A
    // new page or Space with the id of a deleted one must not take over its
    // versions, or the approval to publish there.
    //
    // A record holds a copy of the draft. Once the draft is gone, the record
    // stays only while the published page shows the same text.
    await sql`CREATE FUNCTION keep_content_reviews() RETURNS trigger
      LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
      DECLARE
        v_ids varchar[];
      BEGIN
        -- Locked first, so that the statements below see a version that was
        -- being published in the meantime.
        SELECT array_agg(locked.id) INTO v_ids FROM (
          SELECT id FROM content_reviews WHERE id IN (
            SELECT r.id FROM removed_nodes n
              JOIN content_reviews r ON r.node_id = n.id
            UNION ALL
            SELECT r.id FROM removed_nodes n
              JOIN content_reviews r ON r.target_space_id = n.id
            UNION ALL
            SELECT r.id FROM removed_nodes n
              JOIN content_reviews r ON r.published_node_id = n.id
          ) ORDER BY id FOR UPDATE
        ) locked;
        IF v_ids IS NULL THEN
          RETURN NULL;
        END IF;

        UPDATE content_reviews SET source_deleted_at = now()
          WHERE id = ANY (v_ids) AND source_deleted_at IS NULL
            AND node_id IN (SELECT id FROM removed_nodes);
        UPDATE content_reviews SET target_deleted_at = now()
          WHERE id = ANY (v_ids) AND target_deleted_at IS NULL
            AND target_space_id IN (SELECT id FROM removed_nodes);
        DELETE FROM content_reviews r
          WHERE r.id = ANY (v_ids) AND r.source_deleted_at IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM nodes n
              WHERE n.id = r.published_node_id
                AND n.attributes->>'publicationId' = r.id
            );
        RETURN NULL;
      END; $$`.execute(db);
    await sql`CREATE TRIGGER trg_keep_content_reviews
      AFTER DELETE ON nodes REFERENCING OLD TABLE AS removed_nodes
      FOR EACH STATEMENT EXECUTE FUNCTION keep_content_reviews()`.execute(db);
  },
  async down(db) {
    // The version before this cannot hold these, and would drop them.
    const kept = await sql<{ id: string }>`SELECT id FROM content_reviews
      WHERE source_deleted_at IS NOT NULL
        OR target_deleted_at IS NOT NULL`.execute(db);
    if (kept.rows.length > 0)
      throw new Error(
        `Export and remove the content reviews of deleted pages and Spaces before rolling back (${kept.rows.length} left).`
      );
    await sql`DROP TRIGGER trg_keep_content_reviews ON nodes`.execute(db);
    await sql`DROP FUNCTION keep_content_reviews()`.execute(db);
    await sql`DROP INDEX content_reviews_target_space_idx`.execute(db);
    await sql`DROP INDEX content_reviews_published_node_idx`.execute(db);
    await sql`ALTER TABLE content_reviews
      DROP COLUMN source_deleted_at,
      DROP COLUMN target_deleted_at,
      ADD CONSTRAINT content_reviews_node_id_fkey
        FOREIGN KEY (node_id) REFERENCES nodes(id) ON DELETE CASCADE,
      ADD CONSTRAINT content_reviews_target_space_id_fkey
        FOREIGN KEY (target_space_id) REFERENCES nodes(id) ON DELETE CASCADE`.execute(
      db
    );
  },
};
