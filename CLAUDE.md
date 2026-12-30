# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Colanode is an open-source, local-first collaboration platform supporting real-time chat, rich text editing, customizable databases, and file management. It uses a sophisticated CRDT-based architecture (powered by Yjs) to enable offline-first operation with automatic conflict resolution.

## Commands

### Development

```bash
# Install dependencies (also runs postinstall script to generate emoji/icon assets)
npm install
```

Prefer running dev/build/compile/format commands inside the specific app or package directory.

**Note:** Tests exist for `apps/server` and `apps/web` and are run with Vitest. Prefer running tests in the relevant app directory; `npm run test` at the repo root runs the same suites via Turbo.

### Individual App Development

**Server:**

```bash
cd apps/server
cp .env.example .env  # Configure environment variables
npm run dev           # Start server with hot reload

# Start dependencies (Postgres, Redis, Mail server) via Docker Compose
docker compose -f hosting/docker/docker-compose.yaml up -d

# Include MinIO (S3-compatible storage) for testing
docker compose -f hosting/docker/docker-compose.yaml --profile s3 up -d
```

**Web:**

```bash
cd apps/web
npm run dev
```

**Desktop:**

```bash
cd apps/desktop
npm run dev
```

### Utility Scripts

Located in `scripts/`:

```bash
cd scripts

# Generate emoji assets (run from scripts directory)
npm run generate:emojis

# Generate icon assets (run from scripts directory)
npm run generate:icons

# Seed database with test data (run from scripts directory)
npm run seed
```

Note: Generated emoji and icon assets are git-ignored. These are regenerated on `npm install` via the postinstall hook.

## Architecture

Read [docs/architecture.md](docs/architecture.md) before you change how parts fit together. It covers the packages and their dependencies, the path of an edit, the sync streams, the tables, and the node types. When the structure changes, update it in the same change.

Keep these points in mind for every change:

- Clients read and write the local SQLite database first. `MutationService` sends queued changes over HTTP, and synchronizers receive changes over WebSocket.
- `apps/web`, `apps/desktop`, and `apps/mobile` are thin. Shared client logic belongs in `packages/client`, and components in `packages/ui`.
- `packages/core` and `packages/crdt` are used by the server and the clients, so a change there affects both.
- Node types and their permission checks live in `packages/core/src/registry/nodes/`.

### Configuration System

**Server Configuration:**

The server uses a JSON-based configuration system with smart reference resolution:

- **Config File Location**: Set via `CONFIG` environment variable (e.g., `CONFIG=/path/to/config.json`)
- **Default Behavior**: If `CONFIG` is not set, server uses schema defaults from `apps/server/src/lib/config/`
- **Example Config**: See `apps/server/config.example.json` for a complete template

**Reference Resolution:**

The config system supports special prefixes for dynamic value loading:

- `env://VAR_NAME` - Resolves to environment variable at runtime (required, fails if not set)
- `file://path/to/file` - Reads and inlines file contents at runtime (useful for certificates/secrets)
- Direct values - Plain strings/numbers/booleans in JSON

**Example:**
```json
{
  "postgres": {
    "url": "env://POSTGRES_URL",
    "ssl": {
      "ca": "file:///secrets/postgres-ca.pem"
    }
  },
  "storage": {
    "provider": {
      "type": "s3",
      "endpoint": "env://S3_ENDPOINT",
      "accessKey": "env://S3_ACCESS_KEY",
      "secretKey": "env://S3_SECRET_KEY"
    }
  }
}
```

**Required Configuration:**
- Only `postgres.url` is truly required (defaults to `env://POSTGRES_URL`)
- All other settings have sensible defaults in the Zod schemas
- Storage defaults to `file` type with `./data` directory
- Redis defaults to `env://REDIS_URL` but has fallback behavior

**For Docker/Production:**
1. Copy `apps/server/config.example.json` to your own config file
2. Update values (use `env://` for secrets, direct values for non-sensitive settings)
3. Mount your config file and set `CONFIG=/path/to/mounted/config.json`
4. Set required environment variables referenced by `env://` pointers

**For Local Development:**
- Use `.env` file in `apps/server/` directory
- Server will use schema defaults if no config file is provided
- See `apps/server/.env.example` for available environment variables

**Config Validation:**
- All config is validated using Zod schemas at startup
- Validation errors show clear messages about missing/invalid values
- Server exits immediately if config is invalid

**Client Apps:**

- Use standard `.env` files for build-time configuration
- Runtime configuration fetched from server

## Testing

**Automated Tests (Vitest):**

- `apps/server`: `npm run test`
- `apps/web`: `npm run test`
- Repo root: `npm run test` (runs app tests via Turbo)
- Focus manual verification on areas without test coverage
- Include clear verification steps in pull request descriptions

## Development Tips

### Working with CRDTs

When modifying node or document schemas:

1. Update Zod schema in `packages/core/src/registry/nodes/<type>.ts`
2. The CRDT layer automatically handles schema validation via `YDoc.update()`
3. Test with multiple clients to verify conflict resolution
4. Remember: updates are append-only, deletions use tombstones

### Debugging Synchronization

**Client-side:**

- Check `mutations` table for pending operations
- Check `cursors` table for sync position
- Use browser DevTools WebSocket tab to inspect messages

**Server-side:**

- Logs are in JSON format (Pino logger)
- Look for `synchronizer.input` / `synchronizer.output` messages
- Check `node_updates` table for stored updates
- Verify revision numbers are incrementing

### Database Migrations

**Server (Postgres):**

- Schema defined in `apps/server/src/data/schema.ts`
- Migrations live in `apps/server/src/data/migrations` and run via the Kysely migrator in `apps/server/src/data/database.ts`
- Add a migration for schema changes; avoid manual production edits. For local dev, dropping the DB is a last resort.

**Client (SQLite):**

- Schema versioning handled in `packages/client/src/databases/workspace/schema.ts`
- Migrations live in `packages/client/src/databases/workspace/migrations` and run via `packages/client/src/databases/workspace/migrate.ts`
- Migrations run automatically on app startup

### Adding a New Node Type

1. Create schema in `packages/core/src/registry/nodes/<type>.ts`
2. Define attribute schema, document schema (if collaborative), and permissions
3. Register in `packages/core/src/registry/nodes/index.ts`
4. Update server-side node creation logic in `apps/server/src/lib/nodes.ts`
5. Add client-side service in `packages/client/src/services/`
6. Create UI components in `packages/ui/src/components/`

### Storage Backends

Server supports multiple storage backends for files:

- **File** (default) - Local filesystem storage in `./data` directory
- **S3** - AWS S3 or compatible (MinIO, DigitalOcean Spaces, etc.)
- **GCS** - Google Cloud Storage
- **Azure** - Azure Blob Storage

**Configuration:**

Configure via `storage.provider.type` in your config file. Examples:

**Filesystem (default):**
```json
{
  "storage": {
    "provider": {
      "type": "file",
      "directory": "./data"
    }
  }
}
```

**S3-compatible:**
```json
{
  "storage": {
    "provider": {
      "type": "s3",
      "endpoint": "env://S3_ENDPOINT",
      "accessKey": "env://S3_ACCESS_KEY",
      "secretKey": "env://S3_SECRET_KEY",
      "bucket": "env://S3_BUCKET",
      "region": "env://S3_REGION",
      "forcePathStyle": false
    }
  }
}
```

**GCS:**
```json
{
  "storage": {
    "provider": {
      "type": "gcs",
      "bucket": "env://GCS_BUCKET",
      "projectId": "env://GCS_PROJECT_ID",
      "credentials": "file:///secrets/gcs-credentials.json"
    }
  }
}
```

**Azure:**
```json
{
  "storage": {
    "provider": {
      "type": "azure",
      "account": "env://AZURE_STORAGE_ACCOUNT",
      "accountKey": "env://AZURE_STORAGE_ACCOUNT_KEY",
      "containerName": "env://AZURE_CONTAINER_NAME"
    }
  }
}
```

See `apps/server/src/lib/storage/` for implementations and `apps/server/src/lib/config/storage.ts` for full schema.

## Important Considerations

- **Generated Assets:** Emoji and icon files are generated during `npm install`. Don't commit these to git.
- **Local-First Mindset:** Always assume network can fail. Design features to work offline first.
- **Mobile App:** The `apps/mobile` is experimental and not production-ready.
- **Performance:** For large workspaces, synchronizers per root node can cause memory pressure. Monitor closely.
