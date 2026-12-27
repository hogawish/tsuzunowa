# Server usage history

Set `TSUZUNOWA_USAGE_ENABLED=true` on each server process and restart to collect usage. Collection defaults to off. Migration 00043 creates two tables regardless of the setting. Expiry continues hourly when collection is off. No extra service is needed.

## The usage page

People who may manage the whole server see **Usage and cost** under Server administration. It shows sizes and traffic for the server, a workspace or a Space over 24 hours, 7 days, 30 days or a year. It also shows limits, the date each limit would be reached, and an estimate of the monthly cloud cost. The page says so when collection is off or nothing has been collected yet, and gray columns mark time without records.

`GET /client/v1/accounts/server-administration/usage` and its `/series` return the same numbers. Both check for a server operator. Workspace owners and Agent keys are refused. The name of a Space is returned only to an operator who may open that Space, by the same check as the access history. Others get its identifier, sizes and traffic with `hidden: true`. A Space or workspace that no longer exists has `deleted: true`.

Every setting in the `usage` section of the config file is optional:

| Setting             | Default                                                | Meaning                                          |
| ------------------- | ------------------------------------------------------ | ------------------------------------------------ |
| `warnPercent`       | 80                                                     | Share of a limit that shows a warning            |
| `criticalPercent`   | 95                                                     | Share of a limit that shows the stronger warning |
| `attachmentLimitGb` | none                                                   | Limit for attachments                            |
| `databaseLimitGb`   | none                                                   | Limit for the whole database                     |
| `cloudPlans`        | [cloud-prices.json](./src/lib/usage/cloud-prices.json) | Replaces the whole price table                   |

The disk that holds attachments is checked without a setting when storage is local. 1 GB is 1024³ bytes.

Every price names its source page and the date it was checked. Prices are list prices in US dollars. Check them again before relying on an estimate. The page adds ranges for what the records leave out: write-ahead log and free space, app files and protocol overhead, and storage requests. Tax, load balancers, public addresses, monitoring, support plans and discounts are not included.

Warnings appear only on the page. Nothing is sent by email or chat.

## Reading the tables

Run [usage-report.sql](./usage-report.sql) with a read-only operator account. The first result covers completed hours. To inspect the current minute, select `minutes = 1` and include the current bucket after the next flush. Treat workspace and Space identifiers as internal. History retains these IDs until expiry, including deleted scopes. No page or user identifiers, file paths, or payload contents are stored by this feature.

## Reading a series

- An empty workspace and Space key selects the server total. A nonempty workspace with an empty Space key selects that workspace's total. Both keys set selects one Space. Never add the levels together.
- Traffic is sparse. Sum one resolution within one scope and time range. The 1, 5, 60 and 1440 minute UTC series retain approximately 1, 7, 90 and 730 days respectively. Each flush upserts incremental bytes into all four series. Multiple processes can contribute. Absent rows can mean idle time or missing measurements.
- Capacity is a point-in-time gauge. Read the latest successful hourly sample or the last sample per scope for a UTC day. Do not sum snapshots over time. Hourly and daily series retain 90 and 730 days.
- Authenticated client HTTP bodies and WebSocket messages are measured from the server's perspective. Space attribution covers verified Space sync and file paths. General HTTP, chat and mixed requests can contribute only to broader totals. Upload traffic uses acknowledged TUS offsets. Invalid bodies, partial transfers, unsuccessful sends, headers, transport overhead, compression, anonymous requests, static assets and storage-provider traffic are outside or incompletely covered. These are operational estimates, not invoice records.
- Counts cover current nodes, records (a subset), and completed uploads. Text and history bytes are the stored size of the attributes, document content and retained updates, after PostgreSQL compression. Before the usage page was added they were the size of the serialized text, so older samples can be larger. Attachment bytes are the recorded file sizes. Once an external storage is configured or used, the page shows attachments on the server apart from those that were moved, and the disk forecast counts only what stays on the server. `attachmentLimitGb` still counts all attachments, wherever they are. No database indexes, unused pages, storage versions or WAL are included. Non-Space or detached data may appear only at broader levels.

## Operational checks

Each process flushes roughly once per minute. The buffer limits new detailed keys at 4096 entries per flush and retains the server total. Overflow and failed writes warn without logging payloads. Failed batches are discarded to avoid replaying ambiguous commits. Abrupt shutdown can lose unflushed data. Disable collection and restart if overhead becomes excessive.

Maintenance runs at startup and every five minutes while enabled. PostgreSQL transaction advisory locks and a stored hourly marker avoid redundant successful capacity scans. The scan reads across source tables and has a 30-second statement timeout. Failure leaves a gap and the next maintenance cycle can retry. On a synthetic 3.7 GB database with 100,000 nodes, 60,000 attachments and 460,000 retained updates, one scan took 0.2 to 0.4 seconds with a warm cache. With the database held to 1 CPU and 1 GB of memory it took 0.5 seconds, and page reads running at the same time did not slow down. A scan from a cold disk was not measured. Expiry runs separately in batches of up to 20,000 rows per table and resolution per pass. A backlog can delay expiry. Monitor table sizes, query times and autovacuum on a representative dataset before rollout. Compare against proxy totals without expecting identical counts.
