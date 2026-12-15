import { Migration, sql } from 'kysely';

export const createDocumentHistory: Migration = {
  up: async (db) => {
    await sql`
      create table document_history (
        document_id varchar(30) not null references documents(id) on delete cascade,
        revision bigint not null,
        captured_at timestamptz not null,
        content jsonb not null,
        primary key (document_id, revision)
      );
      create index document_history_captured_at_index
        on document_history (captured_at);

      create function capture_document_history() returns trigger
      language plpgsql as $$
      declare
        captured timestamptz := statement_timestamp();
        last_capture timestamptz;
      begin
        if old.content = new.content or old.revision = new.revision then
          return new;
        end if;

        if not exists (
          select 1 from nodes n
          where n.id = old.id and n.workspace_id = old.workspace_id
            and n.type in ('page', 'record')
            and n.attributes->>'publicationId' is null
        ) then
          return new;
        end if;

        select h.captured_at into last_capture
        from document_history h
        where h.document_id = old.id
        order by h.revision desc limit 1;

        if last_capture is null or last_capture <= captured - interval '5 minutes' then
          insert into document_history (document_id, revision, captured_at, content)
          values (old.id, old.revision, captured, old.content)
          on conflict do nothing;
        end if;
        return new;
      end;
      $$;

      create trigger capture_document_history
      after update of content on documents
      for each row execute function capture_document_history();
    `.execute(db);
  },
  down: async (db) => {
    await sql`
      drop trigger capture_document_history on documents;
      drop function capture_document_history();
      drop table document_history;
    `.execute(db);
  },
};
