<!-- Modified by hogawish: introduce Tsuzunowa, its source preview, and Colanode origins. -->

# Tsuzunowa（つづのわ）

<img src="assets/images/tsuzunowa-lockup.png" alt="Tsuzunowa: two notebooks bound by a circular ring and the Fraunces wordmark" width="520" />

**One original. Many ways to work together.**

Tsuzunowa is an open-source, local-first collaboration workspace for pages,
databases, and files. Keep a page in one place, share it with the people who need
it, and open that same original from different Spaces.

The name combines **綴る (tsuzuru, to write or bind together)** and
**輪 (wa, a circle)**: bring your work together and extend the circle of people
who can work with it.

> **Built on Colanode.** Tsuzunowa is an independently maintained fork of
> [Colanode](https://github.com/colanode/colanode), not an official Colanode release
> or service. We retain the upstream Apache 2.0 license and attribution.
> See [FORK.md](FORK.md) for the development history and changes.

[Latest alpha release](https://github.com/hogawish/tsuzunowa/releases/tag/v0.2.0-alpha.3)
· [Roadmap and discussion](https://github.com/hogawish/tsuzunowa/issues/1)
· [Report a problem](https://github.com/hogawish/tsuzunowa/issues)
· [Apache 2.0](LICENSE)

## What you can do

- **Write and organize together.** Use rich-text pages, images, videos, files,
  structured databases, table and board views, and real-time editing.
- **Share the original page.** Invite people with view or edit access. Shared
  pages appear in **Shared with me**, with inherited access to child pages.
  Add a reference in another Space's sidebar to open the same original.
- **Find your Spaces.** Search names, filter by members and tags, combine AND/OR
  groups, and save named views as links. Personal pins, sorting, and Hide help
  keep your own sidebar useful.
- **Work directly with blocks and records.** Copy block links, change block
  formatting and background colors, select rows for bulk actions, and drag
  records in a saved manual order or move cards on a board.
- **Move content between tools.** Export HTML or PDF, or use Notion ZIP to carry
  page hierarchies, database CSVs, and original body attachments. Import Notion
  HTML/Markdown and CSV exports into new pages and databases.

**Current development focus: sharing and Notion migration.** We want people to
collaborate around one original and carry their content to other tools.

## Sharing without duplicating pages

Workspaces contain Spaces; Spaces organize pages and databases. A page reference
in another Space points to the original page, rather than creating a copy.
The reader still needs access to the source page. References and saved-view
links do not grant access by themselves.

Page sharing works within one Workspace. Parent-page grants extend to descendant
pages and owned databases; keep private internal notes outside a shared parent.
Page editing, database operations, and access administration have distinct
permission rules. See [sharing and Space views](docs/sharing-and-space-views.md)
before setting up a shared project.

## Try the alpha

**Node.js 26 source build.** Follow the [Node.js 26 preview guide](docs/node26-preview.md)
to build the Web and API Docker images with Node.js 26 LTS and try them
locally with fresh test data.

**Development preview from source:** follow the
[unified trial guide](docs/unified-trial.md) to build and test groups, database
canvas, content review, and Bridge settings. Expect frequent changes to the
Groups interface and possible changes to permission rules as the preview evolves.

**On-demand reading preview:** set `"workspace": { "readMode": "on-demand" }`
in the API configuration. Restart the API and reopen the Web client after
closing its tabs. The same Web build can connect to servers set to
`"full"` or `"on-demand"`. Servers with no setting keep full sync unless the
Web build opts into the existing `VITE_WORKSPACE_READ_MODE=on-demand` preview.

The Web client chooses a read mode when its worker starts. It keeps full sync
while there are unsent edits or unfinished uploads, and keeps on-demand
reading while there are saved local drafts. Finish the pending work, then
close all tabs and reopen the app to switch. When the API is unreachable at
startup, the Web client uses the last cached server setting.

In on-demand mode, the client reads the selected Space, page, database
record list, and document body from the configured server. Opened documents
are kept in a bounded offline cache. Use **Keep offline** to pin an item.
Open a saved Table view to read up to 40 rows and its displayed fields per
page. The preview supports manual order, a single numeric or checkbox sort,
and saved name, text, number, checkbox, select, and multi-select filters.
Open a saved Board view grouped by a select or multi-select field to load
cards in the visible columns. Each column shows up to 20 cards at a time and
uses the saved filters, card order, and supported sort options above. Click a
card to open its record. Use the standard app to move cards or edit settings.
Saved database views require a connection. **New page** and **New record**
create a child in the current Space, page, folder, or database when your role
allows it. New records start with empty fields, so filters or grouping in a
particular view may hide them. Use **All records** to find them.
If creation could not be confirmed, reconnect and choose **Retry creation**.
You can close and reopen the dialog with **Resume creation** while staying on
the same parent page or database.
For a populated self-hosted
database, see [PostgreSQL indexes for on-demand navigation](docs/browse-navigation-indexes.md).
Open a page or record and choose
**Edit document** to edit its supported rich-text blocks through your Space
permissions. Each save checks access and the saved revision on the server.
If the connection drops during a save, use **Retry save** in the same tab.
The server records the saved revision with the operation, and repeating the
same request returns that revision once access has been checked. When the
server cleanup job is enabled, it removes save receipts older than seven days.
If a save conflicts, copy the changes you want to keep and select
**Keep draft and close**. The page reloads the latest saved version. Select
**Edit document**, then **Start new edit** to apply your changes to that
version. You can still restore the conflicting draft for copying in the same
browser profile. Drafts that can still be saved show **Save recovered draft**.
Editing and restoring require a connection and current editing access.
Clearing local app data removes its drafts. Use the
standard Web build for other view layouts, live collaborative editing, and
operations outside this preview.

**Tsuzunowa is in alpha.** `v0.2.0-alpha.3` provides matched, versioned
`linux/amd64` container images for the self-hosted Web client and API.
Earlier source-preview tags remain available. Native desktop/mobile installers
are not included. The official Colanode apps and cloud service
do not include these fork-specific features.

> **Updating an existing install?** [Keep your existing Compose project name](docs/container-images.md#keep-your-compose-project-name-when-updating). The commands below are for fresh installations.

With Git, Docker, and Docker Compose installed:

```sh
git clone --branch v0.2.0-alpha.3 https://github.com/hogawish/tsuzunowa.git tsuzunowa
cd tsuzunowa
docker compose -p tsuzunowa -f hosting/docker/release.yaml pull
docker compose -p tsuzunowa -f hosting/docker/release.yaml up -d --wait
```

1. Open the [local Web app](http://localhost:4000).
2. In **Add a server**, enter `http://localhost:3000/config`.
3. Create a local account and a Workspace.

The preview binds to loopback ports 3000 and 4000 and stores the database and
uploaded files in named Docker volumes. The examples use the Compose project
name `tsuzunowa` for a fresh installation.
This configuration is for local evaluation; review the configuration before
exposing a server to other people.

To stop the preview and keep its data:

```sh
docker compose -p tsuzunowa -f hosting/docker/release.yaml down
```

For upgrades and recovery, follow the
[release notes](docs/releases/v0.2.0-alpha.3.md) and
[container guide](docs/container-images.md), including backing up both
the database and uploaded files. Deploy matching Web and API versions.

Some application, package, and configuration names still use `colanode` while
the Tsuzunowa naming transition is in progress.

## Import and export

Open **settings gear → Export page** to export a page, record, database view,
or shared page. Notion ZIP can include subpages, databases, and referenced body
attachments, including images, video, audio, PDFs, and other files without
transcoding.

This is content migration, not continuous synchronization or a complete backup:

- Notion's ZIP importer may change formatting or retain some media as links.
  File import does not reliably recreate native inline databases or attach
  each exported row's HTML body to its corresponding CSV record.
- Imported CSV properties start as text. Views, formulas, relations, permissions,
  comments, and edit history are not recreated with full fidelity.
- A separate **Copy directly to Notion** option can create native media and
  inline database blocks using a user-supplied Notion connection. This route
  remains experimental; real application-token transfer has not been verified
  in the public release acceptance.

See [the import/export guide](docs/page-export.md) for supported content,
file limits, setup, and validation evidence.

To preview migration of a Notion HTML export into Tsuzunowa with Claude Code, use
[`/notion-to-tsuzunowa`](.claude/skills/notion-to-tsuzunowa/RUN.md). The guide
walks through setup, saved link checks, and the optional migration ledger.

For a connected migration preview, use
[`/notion-to-tsuzunowa-api` or `/notion-to-tsuzunowa-plugin`](.claude/notion-connected-migration/RUN.md).
They copy page trees and links from Notion through Tsuzunowa Bridge.

## Development

Use Node.js 26 LTS. The [.node-version](.node-version) file pins the version
used by CI, including its bundled npm. Install dependencies from the committed
lockfile and use Docker for the supporting services and server tests.

The official Node.js binary for Linux requires libatomic. On Ubuntu, install
the `libatomic1` package if it is missing.

```sh
git clone https://github.com/hogawish/tsuzunowa.git tsuzunowa
cd tsuzunowa
npm ci
```

The monorepo keeps apps under `apps/` and shared code under `packages/`.
Internal workspace packages currently use `@colanode/*` names.

- `apps/server`: Fastify API, Postgres, Redis-compatible service, and file storage.
- `apps/web`: browser client.
- `apps/desktop` and `apps/mobile`: inherited client sources; not part of this
  preview's validated release targets.
- `packages/core`, `client`, `crdt`, and `ui`: shared types, local data and sync,
  Yjs documents, and interface components.

The inherited client architecture caches data locally and uses Yjs CRDTs for
collaborative editing. Individual sharing and migration operations also use
authenticated server requests; do not assume every feature works offline.

See [repository guidelines](AGENTS.md), the
[server guide](apps/server/README.md), and
[reproducible checks](FORK.md#reproduce-checks) for setup and validation.
Please report Tsuzunowa-specific issues in
[this repository](https://github.com/hogawish/tsuzunowa/issues).

## Origins and license

Tsuzunowa builds on the work of the
[Colanode contributors](https://github.com/colanode/colanode). The upstream
project supplies the foundation for local-first collaboration, rich-text
editing, databases, messaging, and file storage.

Tsuzunowa's modifications are Copyright 2026 hogawish and are provided under
the [Apache License, Version 2.0](LICENSE). Existing upstream copyright and
attribution notices remain in effect. No affiliation with or endorsement by
the Colanode project is implied.
