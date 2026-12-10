import { sql, type Migration } from 'kysely';

export const createBodySearchFunctions: Migration = {
  up: async (db) => {
    const environment = await sql<{ supported: boolean; unicode: boolean }>`
      select current_schema() = 'public' and current_setting('server_encoding') = 'UTF8'
        as supported, to_regcollation('pg_catalog.pg_c_utf8') is not null as unicode
    `.execute(db);
    if (!environment.rows[0]?.supported) return;

    const collation = environment.rows[0].unicode
      ? sql`pg_catalog.pg_c_utf8`
      : sql`pg_catalog."C"`;
    await sql`
      create function public.tsuzunowa_body_search_fold(value text)
      returns text
      language sql immutable strict parallel safe
      set search_path = pg_catalog
      as $body$ select lower(value collate ${collation}) $body$
    `.execute(db);

    // Keep this projection aligned with sharedPageBody and visibleBlocks.
    // A matched block must be reachable from the document through the body.
    await sql`
      create function public.tsuzunowa_body_search_lines(document_id text, body jsonb)
      returns table (block_id text, line text)
      language sql immutable strict parallel safe
      rows 16
      set search_path = pg_catalog
      as $body$
        with recursive blocks as materialized (
          select entry.key as id, entry.value->>'parentId' as parent, entry.value->'content' as leaves
          from jsonb_each(case when jsonb_typeof(body->'blocks') = 'object'
            and body->>'type' = 'rich_text' then body->'blocks' else '{}'::jsonb end) entry
          where entry.key = entry.value->>'id' and entry.key <> document_id
            and entry.value->>'type' not in ('page', 'file', 'folder', 'database', 'tempFile')
            and jsonb_typeof(entry.value->'id') = 'string'
            and jsonb_typeof(entry.value->'type') = 'string'
            and jsonb_typeof(entry.value->'parentId') = 'string'
            and jsonb_typeof(entry.value->'index') = 'string'
        ), reachable as (
          select * from blocks where parent = document_id
          union all
          select b.* from blocks b join reachable r on r.id = b.parent
        )
        select r.id, string_agg(leaf.value->>'text', '' order by leaf.ordinality)
        from reachable r
        cross join lateral jsonb_array_elements(case when jsonb_typeof(r.leaves) = 'array'
          then r.leaves else '[]'::jsonb end) with ordinality leaf
        where leaf.value->>'type' = 'text' and jsonb_typeof(leaf.value->'text') = 'string'
        group by r.id
      $body$
    `.execute(db);

    // Split once into Unicode code points instead of slicing at each offset.
    // Include pairs for two-character queries, and triples for selectivity.
    await sql`
      create function public.tsuzunowa_body_search_grams(value text, pairs boolean, triples boolean)
      returns setof text
      language sql immutable strict parallel safe
      rows 512
      set search_path = pg_catalog
      as $body$
        select g.gram
        from (
          select ch || lead(ch, 1) over positions as pair,
            ch || lead(ch, 1) over positions || lead(ch, 2) over positions as triple
          from unnest(string_to_array(value, null)) with ordinality chars(ch, ord)
          window positions as (order by ord)
        ) s
        cross join lateral (values (case when pairs then s.pair end),
          (case when triples then s.triple end)) g(gram)
        where g.gram is not null
      $body$
    `.execute(db);

    // Avoid compiling the text projection for each row during index builds
    // and writes. The setting is scoped to this function call.
    await sql`
      create function public.tsuzunowa_body_search_keys(workspace text, document_id text, body jsonb)
      returns text[]
      language sql immutable strict parallel safe
      set search_path = pg_catalog
      set jit = off
      as $body$
        select array_prepend('workspace:' || workspace,
          coalesce(array_agg(distinct gram collate "C"), '{}'::text[]))
        from public.tsuzunowa_body_search_lines(document_id, body) line
        cross join lateral public.tsuzunowa_body_search_grams(
          public.tsuzunowa_body_search_fold(line.line), true, true) gram
      $body$
    `.execute(db);

    // Bootstrap an empty database without an online maintenance step. A
    // populated database builds the same index concurrently via the runbook.
    await sql`
      do $body$
      begin
        if not exists (select 1 from public.documents) then
          begin
            lock table public.documents in share mode nowait;
            if not exists (select 1 from public.documents) then
              create index documents_body_search_idx on public.documents using gin
                ((public.tsuzunowa_body_search_keys(workspace_id, id, content) collate "C"))
                where octet_length(content::text) <= 262144;
            end if;
          exception when lock_not_available then
            null;
          end;
        end if;
      end
      $body$
    `.execute(db);
  },
  down: async (db) => {
    const environment = await sql<{ supported: boolean }>`
      select current_schema() = 'public' and current_setting('server_encoding') = 'UTF8' as supported
    `.execute(db);
    if (!environment.rows[0]?.supported) return;
    await sql`drop index if exists public.documents_body_search_idx`.execute(
      db
    );
    await sql`drop function public.tsuzunowa_body_search_keys(text, text, jsonb)`.execute(
      db
    );
    await sql`drop function public.tsuzunowa_body_search_grams(text, boolean, boolean)`.execute(
      db
    );
    await sql`drop function public.tsuzunowa_body_search_lines(text, jsonb)`.execute(
      db
    );
    await sql`drop function if exists public.tsuzunowa_body_search_fold(text)`.execute(
      db
    );
  },
};
