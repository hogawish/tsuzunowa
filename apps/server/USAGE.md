# Server usage history

Set `TSUZUNOWA_USAGE_ENABLED=true` on each server process and restart to collect usage. Collection defaults to off. The migrations create the tables regardless of the setting. Expiry continues hourly when collection is off. No extra service is needed.

## The usage page

People who may manage the whole server see **Server usage** under **Server administration → Storage & usage**. It shows only what this Tsuzunowa uses. Watch the CPU, memory, network and disks of the server itself with tools on the server. This page does not replace them.

- **Storage used by this Tsuzunowa** is measured when the page opens, also when recording is off: attachments, unfinished uploads, copies of moved attachments, the database with its indexes, its write-ahead log, and the total. Backups, container images, container logs and the files of Valkey cannot be seen from the application. The page lists them as not measured, and they are not in the total.
- **Free disk space** is what is left on each disk that holds the attachments or the database, with a warning when it is low. Other things on the same disk use that space too, so the page gives no share in use.
- **Load** has the traffic, CPU, memory and disk use of each part, described below. A reading can be loaded up to two minutes after it was taken. The page loads new ones every five minutes, or with **Refresh**. An open app that loads and changes nothing has no traffic, which is a zero and not a missing record.
- **Raw readings** downloads every reading of the chosen days.
- **Content and traffic by Workspace** covers 24 hours, 7 days, 30 days or a year.

Time before recording started says "No record". Gray columns mark time without records. Neither is shown as zero.

`GET /client/v1/accounts/server-administration/usage` and its `/series`, `/measurements`, `/measurements/points` and `/readings.csv` return the same numbers. All check for a server operator. Workspace owners and Agent keys are refused. The name of a Space is returned only to an operator who may open that Space, by the same check as the access history. Others get its identifier, sizes and traffic with `hidden: true`. A Space or workspace that no longer exists has `deleted: true`.

Every setting in the `usage` section of the config file is optional:

| Setting             | Default | Meaning                                          |
| ------------------- | ------- | ------------------------------------------------ |
| `warnPercent`       | 80      | Share of a limit that shows a warning            |
| `criticalPercent`   | 95      | Share of a limit that shows the stronger warning |
| `attachmentLimitGb` | none    | Limit for attachments                            |
| `databaseLimitGb`   | none    | Limit for the whole database                     |

A limit is shown only when one is set. 1 GB is 1024³ bytes.

The page once had an estimate of cloud costs, with a `cloudPlans` setting for its prices, and dates on which a limit would be reached. All are gone. A config file that still has the setting starts as before, and the setting does nothing.

Warnings appear only on the page. Nothing is sent by email or chat.

## Load

- **Average** covers the whole period.
- **Period**: the table, the chart and its CSV cover the same time, which the page names above the table. It ends when the page was loaded and starts exactly 24 hours, 7, 30 or 365 days before. The first and the last column of the chart have only the part of their hour or day that is in it.
- **95% of readings** leaves out the busiest 5% of the readings. The time is the last reading at or above it. A year has no such value.
- **Highest** is the highest single reading, with its time.
- **Latest** is the last reading.
- **Limit** is what there is now, such as the memory limit of a container.

A counter, such as network or CPU, becomes a rate: what was counted between two readings, divided by the seconds between them. A burst shorter than 30 seconds is therefore averaged over them. A value that cannot be read is shown as not measured, never as zero or an estimate.

| Counted in                                | Measures                                            | What to know                                                                                                                                                                                    |
| ----------------------------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Connections that the application accepted | Received, sent                                      | Traffic with people, normally through the proxy. Includes HTTP headers and health checks. Leaves out the database, Valkey, external storage, the files of the web app, and what TCP and IP add. |
| Application container                     | CPU, memory, network, disk traffic                  | Needs cgroup v2. Its network mixes everything: people, the database, Valkey and external storage.                                                                                               |
| Database container                        | CPU, memory, network, disk traffic                  | Read through PostgreSQL, whose account must be able to call `pg_read_file` on `/proc` and `/sys`. The superuser in `release.yaml` is. A managed database is not.                                |
| Valkey                                    | CPU, memory, network                                | From its `INFO`.                                                                                                                                                                                |
| Database                                  | Connections, transactions, reads, cache             | Connections need `pg_monitor`. A read from outside its cache can still come from the memory of the operating system.                                                                            |
| Application                               | People and open connections, queries and their time | Only how many, never who. Leaves out the queries of this page.                                                                                                                                  |
| Storage                                   | The sizes at the top of the page, over time         | Every 5 minutes. All others are read every 30 seconds. The write-ahead log needs `pg_monitor`.                                                                                                  |

The containers of the proxy and the web app are not measured. Disk traffic counts whole disks only, so a volume on a network disk is left out.

When several server processes share a database, a reading within 15 seconds of one from another process is skipped. People, connections, traffic and the application container are then those of one process at a time.

## Raw readings

The file has one row for each value: the time in UTC with its offset and again in a form that spreadsheets read as a time, where it was counted, the measure, the value as it was read, its unit, whether it was counted over some seconds or read at that moment, and when the server process started. Content by Workspace and Space follows with the identifiers. Names are not included.

- `Not measured` could not be read.
- `Counting started again here` had no earlier count to compare with, after a restart.
- `No record` marks a gap of more than 45 seconds, with its length in seconds.

Everything on the page can be worked out again from this file, and tests do so. Raw readings and what is worked out from them are both kept for 400 days, so no number outlives the readings behind it. That is about 3 MB a day and 1.2 GB for 400 days. A day has about 90,000 rows. A spreadsheet that holds 1,048,576 rows opens about 10 days at a time.

## Reading the tables

Run [usage-report.sql](./usage-report.sql) with a read-only operator account. The first result covers completed hours. To inspect the current minute, select `minutes = 1` and include the current bucket after the next flush. Treat workspace and Space identifiers as internal. History retains these IDs until expiry, including deleted scopes. No page or user identifiers, file paths, or payload contents are stored by this feature.

## Reading a series

- An empty workspace and Space key selects the server total. A nonempty workspace with an empty Space key selects that workspace's total. Both keys set selects one Space. Never add the levels together.
- Traffic is sparse. Sum one resolution within one scope and time range. The 1, 5, 60 and 1440 minute UTC series are all kept for 400 days. Each flush upserts incremental bytes into all four series. Multiple processes can contribute. Absent rows can mean idle time or missing measurements.
- Capacity is a point-in-time gauge. Read the latest successful hourly sample or the last sample per scope for a UTC day. Do not sum snapshots over time. Hourly and daily series are kept for 400 days.
- Authenticated client HTTP bodies and WebSocket messages are measured from the server's perspective. Space attribution covers verified Space sync and file paths. General HTTP, chat and mixed requests can contribute only to broader totals. Upload traffic uses acknowledged TUS offsets. Invalid bodies, partial transfers, unsuccessful sends, headers, transport overhead, compression, anonymous requests, static assets and storage-provider traffic are outside or incompletely covered. These are operational estimates, not invoice records.
- Counts cover current nodes, records (a subset), and completed uploads. Text and history bytes are the stored size of the attributes, document content and retained updates, after PostgreSQL compression. Before the usage page was added they were the size of the serialized text, so older samples can be larger. Attachment bytes are the recorded file sizes. Once an external storage is configured or used, the page shows attachments on the server apart from those that were moved. `attachmentLimitGb` still counts all attachments, wherever they are. No database indexes, unused pages, storage versions or WAL are included. Non-Space or detached data may appear only at broader levels.

## Operational checks

Each process flushes roughly once per minute. The buffer limits new detailed keys at 4096 entries per flush and retains the server total. Overflow and failed writes warn without logging payloads. Failed batches of traffic are discarded to avoid replaying ambiguous commits. Failed readings are written again. Abrupt shutdown can lose unflushed data. Disable collection and restart if overhead becomes excessive.

Maintenance runs at startup and every five minutes while enabled. PostgreSQL transaction advisory locks and a stored hourly marker avoid redundant successful capacity scans. The scan reads across source tables and has a 30-second statement timeout. Failure leaves a gap and the next maintenance cycle can retry. On a synthetic 3.7 GB database with 100,000 nodes, 60,000 attachments and 460,000 retained updates, one scan took 0.2 to 0.4 seconds with a warm cache. With the database held to 1 CPU and 1 GB of memory it took 0.5 seconds, and page reads running at the same time did not slow down. With 190,000 pages and records, 85,000 attachments and 800,000 retained updates in a 2.3 GB database, limited to 2 CPUs and 2 GB, the first scan after a restart took 1.2 seconds. The scan runs without parallel workers, because the shared memory of a container is too small for them. A scan from a cold disk was not measured. Expiry runs separately in batches of up to 20,000 rows per table and resolution per pass. A backlog can delay expiry. Monitor table sizes, query times and autovacuum on a representative dataset before rollout. Compare against proxy totals without expecting identical counts.
