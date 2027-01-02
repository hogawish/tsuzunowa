-- The attachments that the database expects on this server's disk.
SELECT 'SELECT path FROM uploads WHERE uploaded_at IS NOT NULL'
       || CASE WHEN EXISTS (SELECT FROM information_schema.columns
                            WHERE table_schema = 'public' AND table_name = 'uploads'
                              AND column_name = 'storage_id')
               THEN ' AND storage_id = ''primary''' ELSE '' END
WHERE EXISTS (SELECT FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = 'uploads'
                AND column_name = 'uploaded_at')
\gexec
