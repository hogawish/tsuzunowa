# Server usage history

Set `TSUZUNOWA_USAGE_ENABLED=true` on each server process and restart to collect usage. Collection defaults to off. Migration 00043 creates two tables regardless of the setting. Expiry continues hourly when collection is off. No extra service or public endpoint is needed.

Run [usage-report.sql](./usage-report.sql) with a read-only operator account. The first result covers completed hours. To inspect the current minute, select `minutes = 1` and include the current bucket after the next flush. Treat workspace and Space identifiers as internal. History retains these IDs until expiry, including deleted scopes. No page or user identifiers, file paths, or payload contents are stored by this feature.

## Reading a series

- An empty workspace and Space key selects the server total. A nonempty workspace with an empty Space key selects that workspace's total. Both keys set selects one Space. Never add the levels together.
- Traffic is sparse. Sum one resolution within one scope and time range. The 1, 5, 60 and 1440 minute UTC series retain approximately 1, 7, 90 and 730 days respectively. Each flush upserts incremental bytes into all four series. Multiple processes can contribute. Absent rows can mean idle time or missing measurements.
- Capacity is a point-in-time gauge. Read the latest successful hourly sample or the last sample per scope for a UTC day. Do not sum snapshots over time. Hourly and daily series retain 90 and 730 days.
- Authenticated client HTTP bodies and WebSocket messages are measured from the server's perspective. Space attribution covers verified Space sync and file paths. General HTTP, chat and mixed requests can contribute only to broader totals. Upload traffic uses acknowledged TUS offsets. Invalid bodies, partial transfers, unsuccessful sends, headers, transport overhead, compression, anonymous requests, static assets and storage-provider traffic are outside or incompletely covered. These are operational estimates, not invoice records.
- Counts cover current nodes, records (a subset), and completed uploads. Logical byte totals use serialized JSONB attributes and document content, recorded attachment sizes and retained update bytes with merge metadata. No database indexes, unused pages, storage versions or WAL are included. Non-Space or detached data may appear only at broader levels.

## Operational checks

Each process flushes roughly once per minute. The buffer limits new detailed keys at 4096 entries per flush and retains the server total. Overflow and failed writes warn without logging payloads. Failed batches are discarded to avoid replaying ambiguous commits. Abrupt shutdown can lose unflushed data. Disable collection and restart if overhead becomes excessive.

Maintenance runs at startup and every five minutes while enabled. PostgreSQL transaction advisory locks and a stored hourly marker avoid redundant successful capacity scans. The scan reads across source tables and has a 30-second statement timeout. Failure leaves a gap and the next maintenance cycle can retry. Expiry runs separately in batches of up to 20,000 rows per table and resolution per pass. A backlog can delay expiry. Monitor table sizes, query times and autovacuum on a representative dataset before rollout. Compare against proxy totals without expecting identical counts.
