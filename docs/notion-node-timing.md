# Measuring node creation during a bulk ZIP import

Use a disposable destination. An `apply` run persists data, including when it
stops at an operation limit. Keep production data and credentials out of tests.

## Collect a comparable pair of runs

1. Prepare a synthetic plan with wide databases, deep paths and a mix of
   attribute sizes. Save the destination and the unopened, pre-apply checkpoint
   together. Restore both before each run so existing IDs cannot turn writes
   into successful no-ops. Keep the ZIP, batch size and server settings fixed.
2. Set `TSUZUNOWA_NODE_TIMING=1` independently in the server process and the
   CLI environment. Restart the test server with info logging enabled. The
   server measures **all** nonempty batches consisting only of `node.create`,
   including interactive ones. Keep other writers off this instance.
3. Run [apply](./notion-bulk-zip.md) with `mutationConcurrency` set to 1 and
   then 4. Use `--max-operations=10000` on a fresh plan with at least that
   many nodes to stop before attachments. Check the number and mix of nodes
   actually processed. Compare larger samples before extrapolating. Try 8
   only if the pool, normal response times and rate limits allow it.
4. Repeat with the variable unset on both sides to check instrumentation
   overhead. Unset it and restart the server after the experiment. No timing
   flag is sent in the API request. Timing records omit identifiers, paths,
   node content, SQL and credentials. Ordinary application logs may contain
   sensitive data. Retain only the timing records for analysis.

## Read the timing records

The CLI writes one JSON line with `event=node-phase-timing` to stderr after
the node pool drains, including on refusal if any batches were sent. The
normal stdout result and process exit status determine success. A resumed
run measures only that invocation. `recorded` counts checkpointed operations,
including acknowledged replays. `elapsedMs` and `recordedPerSecond` cover the
node phase, excluding ZIP preparation, attachments and documents.

Each stage has a count and cumulative milliseconds. Some stages overlap.

| CLI field | Meaning |
| --- | --- |
| `select` | SQLite candidate reads, including probes that return no work |
| `encode` | Candidate filtering, CRDT encoding and byte-budget checks |
| `mutate` | End-to-end logical batch calls, including retries and backoff |
| `checkpoint` | Local transactions saving the accepted prefix |
| `batchP50Ms`, `batchP95Ms` | Median and 95th percentile of logical batch calls, including terminal errors |
| `retries`, `rateLimitWaits` | Extra outer attempts and separate HTTP 429 waits during the node phase |

On the server, filter info logs for `event=node-create-timing`. Each record
covers one request from group-role loading through the mutation loop.
Compare `attempted`, `created` and `existing`. Their difference
(`attempted - created - existing`) counts other outcomes. On a clean first
run expect every attempt to create a node. Do not time retries as fresh writes.

| Server field | Meaning |
| --- | --- |
| `batchMs`, `groupRoles` | Request work inside the handler and its initial group lookup |
| `existing`, `decode`, `writePolicy`, `ancestors`, `authorize` in `stages` | ID lookup, CRDT decoding, metadata validation and chat policy, tree fetch and permission/preparation work |
| `transactionStart`, `encode` | Transaction entry, then state encoding including any space creation check |
| `insertUpdate`, `insertNode` | Kysely statements including returned data and PostgreSQL triggers |
| `transactionEnd`, `publish` | Remaining transaction work including collaborations, commit and release, then synchronous event dispatch |
| `acquire`, `commit` | Nested driver calls inside node creation, including pool acquisition and the actual COMMIT call |

For each stage divide the sum of `ms` by the sum of `count` across requests.
A stage ends only when reached, so early returns and failures can have fewer
samples. The driver counters include failed calls. Acquisition includes
connection setup and scheduling, and commit duration includes the round trip.
Neither measures physical disk flushes directly. Do not add driver timings to
their enclosing stages or sum parallel request durations as wall time.
Record PostgreSQL WAL activity, lock waits, connection pressure and ordinary
request latency separately over the same interval.

## Checks before experimenting with grouped writes

Keep the current one-node transaction boundary until these checks pass.

- On an isolated stack, block new WebSocket upgrades on **every** ingress
  and prevent direct connections to the server port. Drain existing sockets
  or restart the isolated workers behind that block. Verify zero active
  upgraded connections on every replica using server/proxy counters. Test
  that a new sync connection fails while the CLI can still use HTTP. Monitor
  for reconnects throughout. A closed browser or an empty access log is
  insufficient. If counters are unavailable, do not assume isolation.
- In a separate sync test allow a subscriber, delay the transaction with
  the lower revision, commit a higher revision first and let the subscriber
  advance. Release the first transaction. Check both updates on the live
  client and after reconnection. Repeat for ordinary parallel writes before
  testing a longer transaction.
- Check success, rejection, success in a batch, a lost reply and a replay.
  Verify per-item results, one history row per new node, correct ancestry,
  permissions and notifications. Test concurrent moves and revoked access.
  Stop the experiment on any mismatch.
