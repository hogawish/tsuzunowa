export interface PageSearch {
  searchQuery: string;
  exclude: string[];
  limit: number;
}

export const escapeLike = (text: string) => text.replace(/[\\%_]/g, '\\$&');

// Substring matching, because names in Japanese have no word boundaries for
// the full-text tables to split on.
export const buildPageSearchQuery = ({
  searchQuery,
  exclude,
  limit,
}: PageSearch): { sql: string; parameters: (string | number)[] } => {
  const text = escapeLike(searchQuery);
  const excluded = exclude.length
    ? `AND id NOT IN (${exclude.map(() => '?').join(', ')})`
    : '';
  return {
    sql: `
      SELECT * FROM nodes
      WHERE type = 'page'
        AND json_extract(attributes, '$.name') LIKE ? ESCAPE '\\'
        ${excluded}
      ORDER BY json_extract(attributes, '$.name') LIKE ? ESCAPE '\\' DESC,
        COALESCE(updated_at, created_at) DESC
      LIMIT ?`,
    parameters: [`%${text}%`, ...exclude, `${text}%`, limit],
  };
};
