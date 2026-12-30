-- Attachments that are not on this server, and so not in this backup: the
-- storage, the size and the name there. Nothing on a version without them.
SELECT $$SELECT storage_id || chr(9) || coalesce(stored_size, size)
              || chr(9) || coalesce(object_key, path)
         FROM uploads WHERE storage_id <> 'primary'
         ORDER BY storage_id, object_key;$$
WHERE (SELECT count(*) FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'uploads'
         AND column_name IN ('storage_id', 'object_key', 'stored_size')) = 3
\gexec
