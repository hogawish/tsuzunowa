# Architecture

How Tsuzunowa is put together: what runs, where the code lives, how an edit
reaches other people, and how data is stored. This is the one place that
describes the structure, so update it in the same pull request when the
structure changes.

## Four ideas to start with

1. **The screen reads a database on your own device, not the server.** Each
   client keeps a small SQLite database. Pages and records are read from it and
   written to it first, then synchronized with the server in the background.
2. **The server checks, stores, and passes on.** Clients check permissions too,
   but the server has the final say.
3. **Pages, database rows, and files are all nodes.** They differ in type, but
   share one way of being stored and synchronized.
4. **Simultaneous edits merge because of Yjs.** Clients send small changes, such
   as "this text was added here", instead of overwriting the whole document.

Not everything works this way. Body search, page sharing, and administration,
for example, ask the server directly and need a connection.

## What runs: the Compose deployment

[`hosting/docker/release.yaml`](../hosting/docker/release.yaml) defines the
self-hosted deployment. It runs four containers.

```mermaid
flowchart TB
  B["Browser<br>app and local SQLite"]
  A["Agent<br>connects with an API key"]
  subgraph HOST["Server machine"]
    WEB["web<br>Caddy, the only published service"]
    SRV["server<br>Node.js and Fastify"]
    PG["postgres<br>PostgreSQL with pgvector"]
    VK["valkey<br>Redis-compatible"]
    V1[("postgres<br>pages and data")]
    V2[("uploads<br>attached files")]
    V3[("caddy<br>certificates")]
    V4[("valkey<br>job queue and more")]
    V5[("identity<br>proof of which server this is")]
  end
  B -->|"HTTP, HTTPS, WebSocket"| WEB
  A -->|"/agent/"| WEB
  WEB -->|"/config, /client/, /agent/"| SRV
  SRV --> PG
  SRV --> VK
  WEB --- V3
  SRV --- V2
  SRV --- V5
  PG --- V1
  VK --- V4
```

The server counts an agent's requests by API key. Without a key it has confirmed,
it counts them by address. See [Agent API keys](agent-api-keys.md#number-of-requests).

The cylinders are volumes: data that stays when a container is replaced. `web`
and `server` share the `gateway` network. `server` reaches `postgres` and
`valkey` over the default network, which `web` is not on.

| Container  | What it does                                                                                                                 | If it stops                                                                                   |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `web`      | Serves the app's files, handles certificates, and forwards API requests and WebSockets to `server`                           | Sync stops, and a browser that has not loaded the app before cannot open it                   |
| `server`   | Sign-in, permission checks, storage, sync, and background jobs such as email, the search index, and Notion imports           | Open tabs keep working with what is on the device, and synchronize when the server returns    |
| `postgres` | The authoritative copy of pages, databases, permissions, and history                                                         | The server cannot do its work                                                                 |
| `valkey`   | Job queue, rate limits, one-time codes, short-lived tickets for opening a WebSocket, and events between servers in a cluster | Jobs, sign-in, and most API requests stop, because the server checks a rate limit there first |

**Back up `postgres` and `uploads` together.** Restoring only one can leave pages
that point to missing files. See the [backup guide](../hosting/backup/README.md),
which also covers files kept in an external storage. Never copy `identity` to
another server.

| Compose file                                                   | Use it to                                                                                                                  |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| [`release.yaml`](../hosting/docker/release.yaml)               | Run a server. Start here                                                                                                   |
| [`external-proxy.yaml`](../hosting/docker/external-proxy.yaml) | Add to `release.yaml` when your own proxy sends requests to both services. See [the gateway guide](gateway.md)             |
| [`fork-preview.yaml`](../hosting/docker/fork-preview.yaml)     | Build the images from source and try them                                                                                  |
| [`docker-compose.yaml`](../hosting/docker/docker-compose.yaml) | Get PostgreSQL and Valkey for development. Its `server` and `web` services are the upstream Colanode images, not Tsuzunowa |

[`hosting/kubernetes`](../hosting/kubernetes/README.md) holds a Helm chart
inherited from Colanode.

## What is in the repository

`apps` holds what runs. `packages` holds the shared parts. `assets` holds images
used in the docs.

```mermaid
flowchart LR
  R["tsuzunowa"]
  R --> APPS["apps<br>what runs"]
  R --> PK["packages<br>shared parts"]
  R --> H["hosting<br>Compose, Kubernetes, backup"]
  R --> S["scripts<br>bulk Notion import, invitations, assets"]
  R --> D["docs<br>guides by feature"]
  APPS --> A1["server"]
  APPS --> A2["web"]
  APPS --> A3["desktop<br>Electron"]
  APPS --> A4["mobile<br>Expo, experimental"]
  APPS --> A5["tauri<br>local libraries, no server"]
  PK --> P1["core<br>types and permission rules"]
  PK --> P2["crdt<br>wraps Yjs"]
  PK --> P3["client<br>local database and sync"]
  PK --> P4["ui<br>screens and editor"]
  PK --> P5["notion-migration<br>Notion conversion"]
```

| Location                    | What it holds                                                                | Open first                                 |
| --------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------ |
| `apps/server`               | API, storage, sync, and background jobs                                      | `src/index.ts`, then `src/app.ts`          |
| `apps/web`                  | What the browser needs to run the shared code                                | `src/main.tsx`, `src/workers/dedicated.ts` |
| `apps/desktop`              | The same for Electron. It is being phased out                                | `src/main.ts`                              |
| `apps/mobile`               | The same for Expo, showing the shared interface in a web view                | `src/app.tsx`                              |
| `apps/tauri`                | A Windows app for [local libraries](#a-library-without-a-server) and servers | `src/main.tsx`, `src-tauri/src/lib.rs`     |
| `packages/core`             | Node types, Zod schemas, and the rules for who can do what                   | `src/registry/nodes/`                      |
| `packages/crdt`             | `YDoc`, the one class through which the rest of the code uses Yjs documents  | `src/index.ts`                             |
| `packages/client`           | Local SQLite databases and sync with the server                              | `src/services/workspaces/`                 |
| `packages/ui`               | React components, the editor, and database views                             | `src/components/`, `src/editor/`           |
| `packages/notion-migration` | Conversion of Notion pages and databases                                     | `src/`                                     |
| `scripts/notion-bulk`       | Bulk import of Notion ZIP files                                              | `cli.ts`                                   |

**The new desktop app is `apps/tauri`.** The Electron app still builds and opens
the workspaces of a server, but gets no new features.

**The client apps are thin; their logic is in `packages`. The server's logic is
in `apps/server` itself.** For a screen, start in `ui`. For sync, look at `client`
and `server`. For permission rules, start in `core`.

On both sides, business logic sits in `src/services/` (and, on the server,
`src/lib/`). Database schemas and migrations are in `packages/client/src/databases/`
and `apps/server/src/data/`. Server jobs are in `apps/server/src/jobs/`.

## What depends on what

### Our own packages

An arrow means "uses".

```mermaid
flowchart TB
  WEB["apps/web"]
  DESK["apps/desktop"]
  MOB["apps/mobile"]
  TAU["apps/tauri"]
  SRV["apps/server"]
  UI["packages/ui"]
  CL["packages/client"]
  CR["packages/crdt"]
  CO["packages/core"]
  NM["packages/notion-migration"]
  WEB --> UI
  DESK --> UI
  MOB --> UI
  TAU --> UI
  UI --> CL
  CL --> CR
  CR --> CO
  SRV --> CR
  SRV --> NM
  NM --> CO
```

Arrows that skip a level are left out. For example, `web` also uses `client`
directly, and almost everything uses `core` directly.

**The server and the clients share only `core` and `crdt` at run time.** A change
to `core` affects both sides. Packages are imported as TypeScript source, so
nothing needs to be built first during development.

### Main libraries

```mermaid
flowchart LR
  subgraph FE["Clients"]
    RE["React<br>interface"]
    TT["Tiptap<br>editor"]
    TS["TanStack<br>routing, queries, live data"]
    TW["Tailwind CSS and Radix UI<br>styles and components"]
    SQ["SQLite<br>local database"]
  end
  subgraph SH["Both sides"]
    YJ["Yjs<br>merges simultaneous edits"]
    ZO["Zod<br>checks the shape of data"]
    KY["Kysely<br>typed SQL"]
  end
  subgraph BE["Server"]
    FA["Fastify<br>API and WebSocket"]
    BM["BullMQ<br>background jobs"]
    TU["tus<br>resumable uploads"]
    SH2["sharp<br>avatar images"]
    AR["argon2<br>password hashing"]
  end
  FE --- SH
  SH --- BE
```

| When this goes wrong                   | Look at                                                 |
| -------------------------------------- | ------------------------------------------------------- |
| The editor behaves oddly               | Tiptap, which is built on ProseMirror                   |
| Simultaneous edits give a wrong result | Yjs                                                     |
| A large database view is slow          | The SQLite queries in `client`, and TanStack DB in `ui` |
| An upload stops                        | tus on the server, `tus-js-client` in `client`          |
| A background job does not run          | BullMQ and `valkey`                                     |

Each client app brings its own SQLite: `sqlite-wasm` in the browser,
`better-sqlite3` in Electron, `expo-sqlite` on mobile, and `rusqlite` in
`apps/tauri`. `client` uses them all through the same interface.

## How an edit reaches other people

Most sync problems can be traced along this path.

```mermaid
sequenceDiagram
  participant E as Your screen
  participant L as Your local SQLite
  participant S as server
  participant P as postgres
  participant O as Another person's device
  E->>L: Save the change and queue it
  L-->>E: Show it right away
  L->>S: Send queued changes in batches (HTTP)
  S->>S: Check permission and shape
  S->>P: Store the change and the new current state
  S-->>L: Accepted or refused
  S->>O: Send the new change (WebSocket)
  O->>O: Merge with Yjs and show it
```

- **Changes go out over HTTP, and new changes come in over WebSocket.** When you
  open something that sync has not reached yet, the client also fetches it ahead
  over HTTP.
- **Unsent changes wait in the local `mutations` table.** They are sent in order
  once there is a connection.
- **A browser can stop a page before the local database has a change.** So a
  change to a title or a property that is under way when the page is left is also
  noted in `localStorage`. The next open page makes it, unless it was made already
  or somebody else has changed the item since.
- **A change that the server keeps refusing is undone on the device.** This
  happens after ten refusals, and the person is told. If text appears and then
  disappears, suspect a missing permission or invalid data. Connection failures
  and internal server errors do not count: the change stays in the queue.
- **An edit never waits for the server.** The state that an update is written on
  is not on the device for most nodes. Without it, the values before and after the
  edit are queued as a `node.edit`, which stays on the device. Once the state can
  be fetched, the edit becomes a `node.update` in the same place of the queue.
- **A value that gave way to someone else's can be kept on the device.** The
  `kept_values` table holds what the person entered, by node and by column or
  title. The value everyone sees is not affected. A small mark beside it lets the
  person enter their own again. An entry goes away once it is chosen, given up,
  or the same as the current value. See
  [`kept-value-service.ts`](../packages/client/src/services/workspaces/kept-value-service.ts).
- **A stream that cannot go on keeps trying.** After five failures it tries once
  a minute, and the status says `Not up to date` until it gets through.
- **Receiving works by position.** Every stored change gets a `revision` number.
  The client remembers the last one it read in its `cursors` table and asks for
  what comes after it.
- **The server never reads past a change that is still being saved.** Revisions
  are handed out before a change is committed, so a lower one can appear after a
  higher one. Whoever writes says from which revision on
  (`hold_sync_position` in the database), and the streams stop there. Code that
  takes a revision itself has to call it first: see
  [`sync-position.ts`](../apps/server/src/lib/sync-position.ts).
- **An event is only a hint to read again.** When the connection to Redis was
  lost, the servers give each other `events.missed`, and every open connection
  reads from its own positions again. See
  [`socket-service.ts`](../apps/server/src/services/socket-service.ts).
- **A lost connection is tried again by its own plan.** A server that answers with
  `Retry-After` is asked neither for its settings nor for a connection before
  that time. It is kept in `metadata`, so that another tab or a reload waits as
  well. Signing out stops all tries as it begins. See
  [`account-socket.ts`](../packages/client/src/services/accounts/account-socket.ts).
- **A device notices when another server answers at the same address.** A server
  has a random `instanceId`, made with its database and kept in backups of it.
  `/config` tells it to everyone. The device notes for each account which server
  last let it in, and signs the account out when that is no longer the one that
  answers. What was saved is not shown then. It is removed once the person has
  signed in to the new server, unless something in it was never sent. An answer
  that is missing, or does not say, changes nothing. See
  [`previous-server.ts`](../packages/client/src/services/accounts/previous-server.ts).
  The `identity` volume is for something else: it keeps two servers with a copy
  of the same database from writing to one external storage.
- **A device compares once what it has with the server.** This brings back what
  it missed before the server did that. See
  [`sync-repair-service.ts`](../packages/client/src/services/workspaces/sync-repair-service.ts).
- **Changed rows go out in rounds.** The first change in a Space goes out at
  once, and those that follow shortly after go out together. Devices that have
  come equally far share one read, but access is checked for each person after
  it. See
  [`node-update-feeds.ts`](../apps/server/src/services/node-update-feeds.ts).
- **In the browser, a page's body is synchronized while the page is open.** Its
  title and properties are synchronized for the whole Space. Desktop and mobile
  synchronize every body, and so does the browser if the server setting
  `scopedDocumentSync` is off.
- **Only one browser tab opens the local database.** Other tabs ask that tab to
  read and write for them. When it is closed, or the browser is about to stop
  it in the background, another tab takes over. See
  [`local-database-connection.ts`](../apps/web/src/lib/local-database-connection.ts).
- **A change that this cuts off is asked for again under the same id.** Which
  changes can be repeated is in
  [`repeat-change.ts`](../packages/client/src/lib/repeat-change.ts). What was
  done is noted in `finished_changes`, so that it is not done twice. A new kind
  of change counts as one that is not repeated until it is listed there.
- **Changing one field of many rows is written a hundred rows at a time.** Each
  row still gets an update of its own, and
  [`record-bulk-service.ts`](../packages/client/src/services/workspaces/record-bulk-service.ts)
  puts them in one transaction, because a browser waits for the disk at the end
  of each.

| Step                           | Files                                                                                                                                                                                                            |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Screen to local database       | [`packages/client/src/handlers/mutations/`](../packages/client/src/handlers/mutations/)                                                                                                                          |
| Local database to server       | [`mutation-service.ts`](../packages/client/src/services/workspaces/mutation-service.ts)                                                                                                                          |
| Check and store on the server  | [`mutations-sync.ts`](../apps/server/src/api/client/routes/workspaces/mutations/mutations-sync.ts), then [`nodes.ts`](../apps/server/src/lib/nodes.ts) and [`documents.ts`](../apps/server/src/lib/documents.ts) |
| Announce the change            | [`event-bus.ts`](../apps/server/src/lib/event-bus.ts), which uses Redis when several servers run as a cluster                                                                                                    |
| Server to other devices        | [`socket-connection.ts`](../apps/server/src/services/socket-connection.ts), [`apps/server/src/synchronizers/`](../apps/server/src/synchronizers/)                                                                |
| Receive on the other device    | [`sync-service.ts`](../packages/client/src/services/workspaces/sync-service.ts), [`synchronizer.ts`](../packages/client/src/services/workspaces/synchronizer.ts)                                                 |
| Decide which tab owns the data | [`dedicated.ts`](../apps/web/src/workers/dedicated.ts)                                                                                                                                                           |

### Streams

Each kind of data has its own stream with its own position. The client sends
`synchronizer.input` with a cursor, and the server answers with
`synchronizer.output`: a batch of items, each with its cursor. The types are in
[`packages/core/src/synchronizers/`](../packages/core/src/synchronizers/).

| Stream                                        | Carries                                                                       |
| --------------------------------------------- | ----------------------------------------------------------------------------- |
| `users`                                       | People in the Workspace                                                       |
| `collaborations`                              | Which Spaces and chats this person can open                                   |
| `node.updates`                                | Changes to nodes, one stream for each Space or chat                           |
| `node.tombstones`, `node.archives`            | Deleted and archived nodes                                                    |
| `document.updates`, `document.scoped.updates` | Changes to bodies: of a whole Space, or of one open page                      |
| `record.activity`, `record.results`           | When a record's body last changed, and values the server computes for records |
| `node.reactions`, `node.interactions`         | Emoji reactions, and what has been seen or opened                             |

Apps that can read the text of a block as one shared text ask for bodies as
`document.updates.text` and `document.scoped.updates.text`. Under the names in
the table, older apps get only the changes that they can read.

Bodies can also be read without a stream: one at a time from
`bodies/:documentId/snapshot`, or up to 50 in one request from
`bodies/snapshots`. Pasting many rows uses the second one, so that it does not
use up the requests a device may make in a minute. The routes are in
[`bodies.ts`](../apps/server/src/api/client/routes/workspaces/bodies.ts).

## How data is stored

```mermaid
flowchart TB
  AC["account<br>a person who signs in"] --> US["user<br>that person in one workspace"]
  WS["workspace"] --> US
  WS --> SP["space"]
  SP --> PA["page"]
  SP --> DB["database"]
  SP --> FO["folder"]
  PA --> PA2["child page"]
  PA --> DB2["database"]
  DB --> RC["record<br>a database row"]
  DB --> VW["database_view"]
  FO --> FI["file"]
  PA --> BO["document<br>the body"]
  RC --> BO2["document<br>the body"]
```

The diagram shows typical places, not every one allowed. Everything from `space`
down, except `document`, is a **node** and is stored in the `nodes` table. The
other node types are `chat`, `channel`, and `message`. A node points to its parent
by ID. Only pages and records have a body.

These are the main server tables:

| Table                | Holds                                                                               |
| -------------------- | ----------------------------------------------------------------------------------- |
| `nodes`              | Current state of each node: title, field values, icon, parent                       |
| `node_updates`       | Changes to nodes, as Yjs updates                                                    |
| `documents`          | Current state of each body                                                          |
| `document_updates`   | Changes to bodies, as Yjs updates                                                   |
| `collaborations`     | Who can open which Space or chat                                                    |
| `page_shares`        | Who a single page is shared with                                                    |
| `account_identities` | Which person at the sign-in provider an account belongs to                          |
| `deleted_nodes`      | Deleted nodes that can still be restored                                            |
| `uploads`            | Information about attached files. The files are in the storage, by default a volume |

**The server keeps both the current state and the changes.** Merging all changes
with Yjs gives the current state, which is kept as JSON so that it can be
queried. Changes are binary in the database and Base64 when sent. Optional jobs
in `apps/server/src/jobs/`, off by default, combine older changes to save space.

The device has the same four tables for nodes and documents, with one difference.
Its `node_updates` and `document_updates` hold only changes that the server has
not confirmed yet, so that they can be undone. Confirmed changes are merged into
`node_states` and `document_states`.

Reactions and read markers are plain rows and do not use Yjs. Messages and files
are nodes, so their properties do.

The server keeps what is deleted in a Space for 30 days, except chat messages.
`trash.days` in the configuration changes that, and 0 turns it off. The node and all below it move
from `nodes` to `deleted_nodes`, and `node_deletions` says who deleted it, when,
and from where. Their changes, bodies, and files stay in the tables above, but no
device is sent them. A restore moves the rows back and gives them new revisions,
so that every device receives them again. The Trash screen asks the server each
time, as devices do not hold what is deleted. It restores up to 100 items with
one request, each by itself, and answers after ten seconds with what is done. The
device asks again for the rest. It is shown only when the server
says in `/config` that it keeps things.

Then a deletion is not confirmed first, except for a Space. A notice offers
**Undo** instead. If the deletion is still queued on the device, it is taken out
of the queue and the node comes back at once, also offline or after a request
that failed. While it is being sent, the device waits for the answer. Once the
server has taken it, the device asks for a restore. If only the answer had been
lost, the node goes away again when the server says so, and a notice points to
the Trash.

What was written before the deletion is sent before it, and comes back with the
node. A file that was not sent completely stays on the device until the rest of it
is sent, also while it is deleted.

An edit that arrives after the deletion is put into what is kept, by the same
code and checks as any other. It comes back with a restore, and never causes one.
So a device goes on sending what was written in a page that went away, and keeps
a hidden copy until the server has all of it. It is shown if the server refuses.

- Server: [`schema.ts`](../apps/server/src/data/schema.ts) lists all tables, and
  [`migrations/`](../apps/server/src/data/migrations/) shows how they came about.
- Device: [`schema.ts`](../packages/client/src/databases/workspace/schema.ts) and
  [`migrations/`](../packages/client/src/databases/workspace/migrations/).

The server-side [case-variant account recovery command](account-recovery-inventory.md) maintains a PostgreSQL journal for a repaired invitation account and its changed memberships. The HTTP inventory remains read-only.

### Node types and permissions

Node types are defined in
[`packages/core/src/registry/nodes/`](../packages/core/src/registry/nodes/), one
file for each, and registered in its `index.ts`. A node type defines:

- the Zod schema of its properties, and of its body if it has one
- the permission checks `canCreate`, `canUpdateAttributes`, `canUpdateDocument`,
  `canDelete`, and `canReact`
- the text to use for search, and the mentions to notify people about

The client and the server run the same checks. A person's role comes from the
Space or chat that the node is in, given directly or through a group. Page shares
are a separate grant that the server resolves. See
[sharing and Space views](sharing-and-space-views.md).

## A library without a server

A **library** is a workspace whose only copy is on one device. It has no account
and connects to nothing. `apps/tauri` shows it with the same screens and editor as
the web app, and the same services write its pages, databases, and bodies. The
parts a server is needed for are replaced in
[`packages/client/src/services/libraries/`](../packages/client/src/services/libraries/):

On the screen it is called a **Device workspace**. Every text takes that name from
`packages/ui/src/lib/workspace-names.ts`. The screen that creates a workspace on
a server offers one as well, and leads to the app with a `tsuzunowa:` link, which
does no more than show the first screen of the app. A page cannot find out whether
the app is installed, so this is only offered inside the app, and by a server that
says where people get it: `"desktopApp": { "url": "https://…" }` in its
configuration.

```mermaid
flowchart LR
  UI["packages/ui"] --> WS["workspace services<br>in packages/client"]
  WS --> LA["library-authority<br>makes changes final"]
  WS --> LF["library-file-service<br>keeps the original files"]
  WS --> LT["library-trash<br>30 days"]
  WS --> LM["library-move<br>checks a move"]
  LA --> LD[("library.db")]
  LT --> LD
  LM --> LD
  LF --> FD["files folder"]
```

| In a shared workspace                            | In a library                                                                                                         |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| The server confirms a change and numbers it      | `LibraryAuthority` merges the queued changes into the current state                                                  |
| A client signs in and has an account             | `createLibraryAccount` stands in for it. Every request it is given fails inside the app                              |
| Attachments are copies that can be fetched again | They are the originals. Neither the cleanup of old files nor "Clear" in the storage settings may touch them          |
| A deleted page is gone                           | It goes to the trash with everything in it                                                                           |
| Workspace migrations                             | The same ones, and then those in `library-database.ts`. A copy is made before an older library is brought up to date |

- The desktop app shows libraries and servers in one window. The page of a server
  is a web view that Tauri does not know, in `src-tauri/src/server/view.rs`. It
  has its own data folder and browser process, can look up no name but that of
  its server, and can call no command of the app. **Never load a page of a server
  in a web view of Tauri**, which would give it the files of a person.
- Such a page gets two things. `window.tsuzunowaMoves` is for
  [moves](tsuzunowa-handoff.md). `window.tsuzunowaShell` lets it say which
  workspaces a person has there, and ask for the list of all workspaces. The app
  draws that list in a window of its own (`src-tauri/src/list.rs`,
  `src/list.tsx`), and tells no server what else is in it.
- A library can be copied to a folder every day. The folder is one a person chose,
  and the Rust side remembers which those are. It removes only copies of the same
  library.
- `WorkspaceService.holdsEverything` is true in a library. **Check it before you
  drop anything from a device because the server has it.**
- `useHasServer()` is false in a library. **Use it to hide what only a server can
  do**, such as sharing, history, reviews, archiving, changing a column's type,
  and calculated columns.
- The Rust side in `apps/tauri/src-tauri/` reads and writes files and the database.
  It only lets the page reach its own data folder and places that the person
  chose, and the page's content security policy blocks other connections.
### Signing in through an organization

A server operator can connect one OpenID Connect provider. The server checks the
provider's answer itself, and hands the app a ticket that works once and only
with a secret that never left the app. The browser app opens the provider in a
window of its own. The desktop app opens the person's browser and waits on
`127.0.0.1`.

`account_identities` says which person at the provider an account belongs to, by
issuer and subject. An account can have one for each issuer. Whether somebody has
to use the provider is decided in one place,
[`settings.ts`](../apps/server/src/lib/sign-in-provider/settings.ts), for
sessions, WebSockets and Agent keys alike. See
[the setup guide](sign-in-provider.md).

## Reading order

1. Read [the four ideas](#four-ideas-to-start-with) and the Compose diagram.
2. Read [`release.yaml`](../hosting/docker/release.yaml) from top to bottom. The
   comments explain the reasons.
3. Follow one edit through [the sequence above](#how-an-edit-reaches-other-people)
   and open each file in the table.
4. Read [`page.ts`](../packages/core/src/registry/nodes/page.ts). One file shows
   the shape of a node and who can do what with it.
5. Pick a feature you care about and trace it from the screen to the database.

### Reading with an agent

Open a checkout in your coding agent and start with something like this:

```text
I want to understand how this repository works, so do not change any code.
Explain what flows where and why, rather than coding details.
Name the file and line behind each answer.
Separate what you confirmed in the code from what you are guessing.
End with one question that checks whether I understood.
```

Questions that work well:

- Which lines in `release.yaml` keep people from reaching `server` without going
  through `web`?
- If all data in `valkey` were lost, what would be gone and what would remain?
- Two people edit the same paragraph at once. What happens, in order?
- I edit a page offline, and someone deletes it meanwhile. What happens?
- Which files decide whether I can see a page, on the client and on the server?
- When I change one field of a record, which rows in which tables change?

## Terms

| Term         | Meaning                                                                                       |
| ------------ | --------------------------------------------------------------------------------------------- |
| local-first  | Reads and writes go to data on the device first; the server is synchronized in the background |
| CRDT         | A data structure that gives the same result whatever order changes arrive in. Yjs is one      |
| node         | The common name for spaces, pages, records, files, and so on                                  |
| root         | The Space or chat at the top of a tree of nodes. Sync runs separately for each root           |
| mutation     | A requested change, made on the device and sent to the server                                 |
| synchronizer | The part that asks for and delivers what comes next in one stream                             |
| tombstone    | A record that a node was deleted, so that other devices delete it too                         |
| migration    | A step that brings database tables to the current version. Runs when the server or app starts |
| volume       | Storage that stays when a container is replaced                                               |
