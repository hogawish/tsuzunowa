<!-- Modified by hogawish: introduce Tsuzunowa, its source preview, and Colanode origins. -->

# Tsuzunowa（つづのわ）

<img src="assets/images/tsuzunowa-lockup.png" alt="Tsuzunowa: two notebooks bound by a circular ring and the Fraunces wordmark" width="520" />

**Original-first.**<br />
**Local or server, always one original.**

One original. Many ways to work together. Tsuzunowa is an open-source
collaboration workspace for pages, databases, and files. Keep a page in one
place, share it with the people who need it, and open that same original from
different Spaces.

It works local-first: pages are read from and written to your own device, so they
open quickly and you can keep writing offline. When you are back online, your
edits are synchronized with that same original.

The name combines **綴る (tsuzuru, to write or bind together)** and
**輪 (wa, a circle)**: bring your work together and extend the circle of people
who can work with it.

> **Built on Colanode.** Tsuzunowa is an independently maintained fork of
> [Colanode](https://github.com/colanode/colanode), not an official Colanode release
> or service. We retain the upstream Apache 2.0 license and attribution.
> See [FORK.md](FORK.md) for the development history and changes.

[Latest alpha release](https://github.com/hogawish/tsuzunowa/releases/tag/v0.4.0-alpha.3)
· [Roadmap](https://github.com/hogawish/tsuzunowa/issues/1)
· [Community discussions](https://github.com/hogawish/tsuzunowa/discussions)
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

## Choose a workspace theme

Open **Settings → App settings → Appearance** and select **Tsuzunowa**
to try the paper sidebar, navy text and orange accents. Select **Classic**
to return to the original design. Classic is the default.

The theme applies to all workspaces for the current account on this device.
System, Light, Dark and the accent color remain app-wide preferences.
[Preview the Appearance settings](docs/appearance.png).

In the editor, choose **Default** to follow the reader's theme. Choose
**Black** or **Navy** to keep that text color across themes. In dark mode,
fixed dark text gets a white backing unless you add a highlight of your own.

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

**Historical organization administration trial:** the [trial guide](docs/organization-administration-trial.md)
shows how to enable Workspace and Space creation controls, personal Workspace
limits, and the chat policy in an independent test stack.

**On-demand reading preview:** build the Web image with
`--build-arg VITE_WORKSPACE_READ_MODE=on-demand` and use the API from the
same checkout. For a local Web build, set `VITE_WORKSPACE_READ_MODE=on-demand`
when running the build. The preview reads the selected Space, page, database
record list, and document body from the configured server. Opened documents
are kept in a bounded offline cache. Use **Keep offline** to pin an item.
Use the standard Web build for editing and saved database views.

**Document sync in the standard Web build.** See the [test guide](docs/open-document-sync-preview.md)
for trying collaborative editing in a separate stack. Opening a document loads its
content and starts live collaborative editing. Pending edits are kept on the
device and sent after reconnecting. To restore root-wide body sync with the
same server and browser data, set `"scopedDocumentSync": false` in the API
configuration, restart the API, and reload the browser. Keep the existing
browser profile. Desktop and older clients continue to use root-wide sync.
After upgrading an existing server, [body search may be temporarily
unavailable while the index is built](docs/body-search-index.md#prepare-an-existing-database).

**Tsuzunowa is in alpha.** `v0.4.0-alpha.3` provides matched, versioned
`linux/amd64` container images for the self-hosted Web client and API.
Earlier source-preview tags remain available. Native desktop/mobile installers
are not included. The official Colanode apps and cloud service
do not include these fork-specific features.

> **Updating an existing install?** [Keep your existing Compose project name](docs/container-images.md#keep-your-compose-project-name-when-updating). The commands below are for fresh installations.

With Git, Docker, and Docker Compose installed:

```sh
git clone --branch v0.4.0-alpha.3 https://github.com/hogawish/tsuzunowa.git tsuzunowa
cd tsuzunowa
docker compose -p tsuzunowa -f hosting/docker/release.yaml pull
docker compose -p tsuzunowa -f hosting/docker/release.yaml up -d --wait
```

1. Open the [local Web app](http://localhost:4000).
2. In **Add a server**, enter `http://localhost:4000/config`.
3. Create a local account and a Workspace.

Setting up a server for an organization? One more setting makes sure that nobody
registers before you do: see [the first operator](docs/first-operator.md).
To use the accounts of your organization, see
[the sign-in provider](docs/sign-in-provider.md).

The built-in Caddy gateway binds to loopback ports 4000 and 4443. HTTP uses
port 4000 by default. The database and uploaded files use named Docker volumes.
The examples use the Compose project name `tsuzunowa` for a fresh installation.
This configuration is for local evaluation; review the configuration before
exposing a server to other people.

To stop the preview and keep its data:

```sh
docker compose -p tsuzunowa -f hosting/docker/release.yaml down
```

For upgrades and recovery, follow the
[release notes](https://github.com/hogawish/tsuzunowa/releases/tag/v0.4.0-alpha.3) and
[container guide](docs/container-images.md), including backing up both
the database and uploaded files. Deploy matching Web and API versions.

Some application, package, and configuration names still use `colanode` while
the Tsuzunowa naming transition is in progress.

### Restrict Space creation within a workspace

In **Workspace settings → General → Space creation**, workspace administrators
can limit new Spaces to administrators who are also allowed by the server.
**Use server policy** restores the server's default for that workspace. The
server still enforces its configured role or allowlist, and creating or editing
pages inside an existing Space follows that Space's permissions. Upgrade all
API replicas before enabling the restriction and keep them on versions that
enforce it.

### Changing your password

Open **Account Settings → Password**. The device you use to change the
password stays signed in. Other devices are disconnected and must sign in
again. Edits waiting to sync stay on those devices and resume syncing after
you sign in with the same account.

When rolling out this feature, update the API and clients together. Reload
any Web tabs opened before the update and update the desktop app before
signing in again. An older client can keep showing its cached workspace
after being disconnected and may provide no sign-in prompt. Keep its local
data so the updated client can recover any queued edits.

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

To migrate from OneNote, [convert a OneDrive ZIP or a Windows notebook copy](docs/onenote-import.md)
and import the result into a page or space.

For an existing imported database, use **Database settings → Supplement from
Notion / migration records** to preview People, select/status and saved-view
supplementation through an administrator-registered read-only connection.
[Browser supplementation and retained migration records](docs/notion-browser-enrichment.md)
describes permissions, setup, explicit deletion and the initial release scope.

### Agent-assisted Notion migration

Open a Tsuzunowa checkout in Claude Code, Codex, or Google Antigravity.
Claude Code discovers the skills in `.claude/skills/`. Codex and Antigravity
discover the same three workflows in `.agents/skills/`. All use the same
local migration runners.

| Skill                        | Source                               | Guide                                                                           |
| ---------------------------- | ------------------------------------ | ------------------------------------------------------------------------------- |
| `notion-to-tsuzunowa`        | Notion HTML ZIP                      | [ZIP migration](.claude/skills/notion-to-tsuzunowa/RUN.md)                      |
| `notion-to-tsuzunowa-api`    | User-configured read-only Notion API | [Connected migration](.claude/notion-connected-migration/RUN.md#via-notion-api) |
| `notion-to-tsuzunowa-plugin` | Authorized Notion MCP connection     | [MCP migration](.claude/notion-connected-migration/RUN.md#via-notion-plugin)    |

Start migration workflows by explicitly selecting a skill, as in Claude Code.
In Codex, select a skill with `$notion-to-tsuzunowa`, for example. In Claude
Code or Antigravity, use the corresponding slash command. The connected
variants require Tsuzunowa Bridge; the MCP variant also requires an authorized
Notion MCP connection with the necessary source-reading tools. Keep the full
checkout because the skills reference bundled runners, guides and shared
libraries. The same runners can also be used directly from a terminal.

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

[Architecture](docs/architecture.md) explains with diagrams what runs, where
the code lives, how an edit reaches other people, and how data is stored.
Internal workspace packages currently use `@colanode/*` names. `apps/desktop`
and `apps/mobile` are inherited client sources and not part of this preview's
validated release targets. The Electron app in `apps/desktop` is being phased
out and gets no new features. The new desktop app is `apps/tauri`.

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
