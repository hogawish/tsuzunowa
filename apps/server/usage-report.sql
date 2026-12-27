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

-- The last hour of raw readings, as they were read. null could not be read,
-- and "restart" had no earlier count to compare with.
SELECT at, started_at, seconds, measured
FROM usage_readings WHERE at >= now() - interval '1 hour' ORDER BY at;

-- Hours of the last week, worked out from the readings. A missing row was not
-- measured. A rate times its weight in seconds is a total.
SELECT bucket, measure, average, peak, peak_at, weight
FROM usage_measurements
WHERE minutes = 60 AND bucket >= date_trunc('hour', now()) - interval '7 days'
ORDER BY measure, bucket;

-- Self-cost of the history tables including indexes and TOAST.
SELECT pg_total_relation_size('usage_traffic') AS traffic_table_bytes,
       pg_total_relation_size('usage_capacity') AS capacity_table_bytes,
       pg_total_relation_size('usage_readings') AS reading_table_bytes,
       pg_total_relation_size('usage_measurements') AS measurement_table_bytes;
COMMIT;
