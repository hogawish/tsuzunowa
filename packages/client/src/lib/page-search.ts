export interface PageSearch {
  searchQuery: string;
  exclude: string[];
  limit: number;
  /** Items whose contents are archived. Neither is offered. */
  archived?: string[];
}

export const escapeLike = (text: string) => text.replace(/[\\%_]/g, '\\$&');

// Substring matching, because names in Japanese have no word boundaries for
// the full-text tables to split on.
export const buildPageSearchQuery = ({
  searchQuery,
  exclude,
  limit,
  archived = [],
}: PageSearch): { sql: string; parameters: (string | number)[] } => {
  const text = escapeLike(searchQuery);
  const excluded = exclude.length
    ? `AND id NOT IN (${exclude.map(() => '?').join(', ')})`
    : '';
  const outsideArchives = archived.length
    ? `AND NOT EXISTS (
          WITH RECURSIVE above(id) AS (
            SELECT nodes.id
            UNION
            SELECT child.parent_id FROM nodes child
            JOIN above ON child.id = above.id
            WHERE child.parent_id IS NOT NULL
          )
          SELECT 1 FROM above
          WHERE id IN (${archived.map(() => '?').join(', ')})
        )`
    : '';
  return {
    sql: `
      SELECT * FROM nodes
      WHERE type = 'page'
        AND json_extract(attributes, '$.name') LIKE ? ESCAPE '\\'
        ${excluded}
        ${outsideArchives}
      ORDER BY json_extract(attributes, '$.name') LIKE ? ESCAPE '\\' DESC,
        COALESCE(updated_at, created_at) DESC
      LIMIT ?`,
    parameters: [`%${text}%`, ...exclude, ...archived, `${text}%`, limit],
  };
};
