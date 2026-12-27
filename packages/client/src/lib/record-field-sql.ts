import { RawBuilder, sql } from 'kysely';

/** One property of a field value held by the row `alias`. */
export const fieldPropertySql = (
  alias: 'n' | 't',
  fieldId: string,
  property: 'type' | 'value'
): RawBuilder<unknown> => {
  const attributes = sql.ref(alias + '.attributes');
  if (/^[A-Za-z0-9_-]+$/.test(fieldId))
    return sql`json_extract(${attributes}, ${'$.fields.' + fieldId + '.' + property})`;
  return sql`(SELECT json_extract(f.value, ${'$.' + property}) FROM json_each(${attributes}, '$.fields') f WHERE f.key = ${fieldId})`;
};
