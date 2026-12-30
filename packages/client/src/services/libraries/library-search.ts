import { sql } from 'kysely';

import type {
  BodySearchPage,
  BodySearchQueryInput,
} from '@colanode/client/queries';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import type { Block, RichTextContent } from '@colanode/core';

const PAGE_SIZE = 20;
const SNIPPET_BEFORE = 40;
const SNIPPET_LENGTH = 180;
// These blocks stand for something else, which has a name of its own.
const EMBEDS = ['page', 'file', 'folder', 'database', 'tempFile'];

type Row = {
  id: string;
  kind: BodySearchPage['results'][number]['kind'];
  name: string | null;
  content: string | null;
};

const any = (conditions: ReturnType<typeof sql<boolean>>[]) =>
  sql<boolean>`(${sql.join(conditions, sql` or `)})`;

/**
 * LIKE takes the 26 letters of English alone for the same in both cases. For
 * others, such as É or Ａ, it looks for the usual ways to write the words.
 */
const patterns = (query: string, encode = (text: string) => text) => {
  const lower = query.toLowerCase();
  const forms = [
    query,
    lower,
    query.toUpperCase(),
    lower.replace(/(^|\s)\S/gu, (first) => first.toUpperCase()),
  ];
  const distinct = new Map(
    forms.map((form) => [
      form.replace(/[A-Z]/g, (letter) => letter.toLowerCase()),
      `%${encode(form).replace(/[\\%_]/g, '\\$&')}%`,
    ])
  );
  return [...distinct.values()];
};

const inJson = (text: string) => JSON.stringify(text).slice(1, -1);

/** The text around the first match in what the page shows. */
const findSnippet = (
  id: string,
  { blocks }: RichTextContent,
  query: string
): string | null => {
  const children = new Map<string, Block[]>();
  for (const block of Object.values(blocks)) {
    if (EMBEDS.includes(block.type)) continue;
    const siblings = children.get(block.parentId);
    if (siblings) siblings.push(block);
    else children.set(block.parentId, [block]);
  }
  const visit = (parentId: string): string | null => {
    const siblings = children.get(parentId) ?? [];
    // Each parent is visited once, whatever the blocks say.
    children.delete(parentId);
    siblings.sort((a, b) => (a.index < b.index ? -1 : 1));
    for (const block of siblings) {
      const line = (block.content ?? []).map(({ text }) => text ?? '').join('');
      const position = line.toLowerCase().indexOf(query);
      if (position >= 0) {
        const start = Math.max(0, position - SNIPPET_BEFORE);
        return line.slice(start, start + SNIPPET_LENGTH);
      }
      const below = visit(block.id);
      if (below !== null) return below;
    }
    return null;
  };
  return visit(id);
};

/**
 * Finds pages, databases and rows by name, and then by the text inside them,
 * the latest edit first. There is no index. Reading 10,000 bodies takes about
 * half a second, and a deleted page leaves no words behind in one.
 */
export const searchLibrary = async (
  { database }: WorkspaceService,
  input: BodySearchQueryInput
): Promise<BodySearchPage> => {
  const query = input.query.trim();
  if (!query) return { results: [], nextCursor: null };
  const offset = Number(input.cursor ?? 0);

  const like = (value: ReturnType<typeof sql>, encode?: typeof inJson) =>
    any(
      patterns(query, encode).map(
        (pattern) => sql<boolean>`${value} like ${pattern} escape '\\'`
      )
    );
  const lower = query.toLowerCase();
  const names = sql`
    select id, type as kind, name, null as content,
      case when lower(name) = ${lower} then 0
        when instr(lower(name), ${lower}) = 1 then 1 else 2 end as rank,
      coalesce(updated_at, created_at) as edited
    from named where ${like(sql`name`)}
  `;
  // The words of a line are apart in the file when some of them are bold or a
  // link. Only then does the first condition not say what is out of question.
  const bodies = sql`
    select n.id, n.type, n.name, d.content, 3,
      coalesce(d.updated_at, d.created_at)
    from documents d join named n on n.id = d.id
    where (${like(sql`d.content`, inJson)} or instr(d.content, '},{') > 0)
      and not coalesce(${like(sql`n.name`)}, false)
      and exists (
        select 1 from json_each(d.content, '$.blocks') block
        where json_extract(block.value, '$.type') not in (${sql.join(EMBEDS)})
          and ${like(sql`(
            select group_concat(text, '') from (
              select json_extract(leaf.value, '$.text') as text
              from json_each(block.value, '$.content') leaf
              order by leaf.key
            )
          )`)}
      )
  `;
  // One character is in nearly every body.
  const inBodies = [...query].length > 1;
  const { rows } = await sql<Row>`
    with named as (
      select id, type, json_extract(attributes, '$.name') as name,
        created_at, updated_at
      from nodes where type in ('page', 'record', 'database')
    )
    select id, kind, name, content from (
      ${names} ${inBodies ? sql`union all ${bodies}` : sql``}
    )
    order by rank, edited desc, id
    limit ${PAGE_SIZE + 1} offset ${offset}
  `.execute(database);

  const results = rows
    .slice(0, PAGE_SIZE)
    .flatMap(({ id, kind, name, content }) => {
      const snippet =
        content === null ? '' : findSnippet(id, JSON.parse(content), lower);
      return snippet === null
        ? []
        : [{ id, kind, name: name || null, snippet }];
    });
  return {
    results,
    nextCursor: rows.length > PAGE_SIZE ? String(offset + PAGE_SIZE) : null,
  };
};
