-- Run in a read-only session as a server operator. All times are UTC.
-- Each scope already includes its children. Never sum across scope levels
-- or across resolutions. A blank workspace identifies the server total.
BEGIN READ ONLY;
SET LOCAL TIME ZONE 'UTC';

-- Last 24 completed UTC hours of recorded client payload traffic.
SELECT bucket, workspace_id, space_id, rx_bytes, tx_bytes
FROM usage_traffic
WHERE minutes = 60
  AND bucket >= date_trunc('hour', now()) - interval '24 hours'
  AND bucket < date_trunc('hour', now())
ORDER BY bucket DESC, workspace_id, space_id;

-- Latest successful snapshot only. Do not carry forward deleted Spaces.
SELECT sampled_at, workspace_id, space_id, nodes, records, files,
       node_bytes, document_bytes, file_bytes, history_bytes, moved_file_bytes
FROM usage_capacity
WHERE minutes = 60 AND bucket = (
  SELECT max(bucket) FROM usage_capacity
  WHERE minutes = 60 AND workspace_id = '' AND space_id = ''
)
ORDER BY workspace_id, space_id;

-- Self-cost of the history tables including indexes and TOAST.
SELECT pg_total_relation_size('usage_traffic') AS traffic_table_bytes,
       pg_total_relation_size('usage_capacity') AS capacity_table_bytes;
COMMIT;
