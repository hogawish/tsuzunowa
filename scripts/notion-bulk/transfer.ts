import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';

import {
  ApiErrorCode,
  apiErrorOutputSchema,
  FILE_UPLOAD_PART_SIZE,
  notionLinkedRepairResultSchema,
  type NotionLinkedRepairInput,
  notionRepairFollowupResultSchema,
  type NotionRepairFollowupInput,
  generateId,
  getIdType,
  getNodeModel,
  IdType,
  serverConfigSchema,
  richTextContentSchema,
  type Mutation,
  type NodeAttributes,
  type NodeStatesOutput,
  type PageExportSnapshot,
  type RichTextContent,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';

import { sha256, type ArchiveFile } from './archive';
import {
  attributes,
  bodyMutations,
  commit,
  forgetVerifyChecks,
  meta,
  putMeta,
  requireVerifiedZipChecks,
  requireConsistentSources,
  type BodyMutation,
  type PlannedFile,
  type PlannedNode,
} from './checkpoint';
import { bindDestination, bindParentId } from './destination';
import { bodyMutation, MUTATION_LIMIT } from './document-updates';
import { NodePhaseTiming } from './node-timing';
import { recordReservations, type PlanSummary } from './plan';
import { iconMimeType } from '../../packages/ui/src/lib/notion-import-html';

export type Target = {
  apiUrl: string;
  workspaceId: string;
  userId: string;
  parentId: string;
};

export type RecordValues = {
  name: string;
  fields: Record<string, string | null>;
};
export type RecordMetadata = {
  id: string;
  databaseId: string;
  name: string;
  fields: Extract<NodeAttributes, { type: 'record' }>['fields'];
};

export type EnrichmentDatabase = {
  id: string;
  parentId: string;
  fields: Extract<NodeAttributes, { type: 'database' }>['fields'];
  // Field IDs at least one record carries a value for. A field outside this
  // list is empty, and may still be given the type Notion says it has.
  usedFields?: string[];
  supportsTextCompanions?: boolean;
  views: {
    id: string;
    attributes: Extract<NodeAttributes, { type: 'database_view' }>;
  }[];
};

export async function discoverPathPrefix(origin: string) {
  for (const path of ['/config', '/api/config']) {
    const response = await fetch(new URL(path, origin), {
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    const isJson = response.headers
      .get('content-type')
      ?.toLowerCase()
      .startsWith('application/json');
    if (
      response.status === 404 ||
      response.status === 405 ||
      (response.ok && !isJson)
    ) {
      await response.body?.cancel();
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Tsuzunowa HTTP ' + response.status + ' at ' + path);
    }
    const config = serverConfigSchema.safeParse(await response.json());
    assert(config.success, 'Invalid Tsuzunowa server config at ' + path);
    const prefix = config.data.pathPrefix;
    if (!prefix) return '';
    assert(
      prefix
        .split('/')
        .every(
          (segment) =>
            /^[A-Za-z0-9._~-]+$/.test(segment) &&
            segment !== '.' &&
            segment !== '..'
        ),
      'Invalid Tsuzunowa API pathPrefix'
    );
    return '/' + prefix;
  }
  throw new Error(
    'Tsuzunowa server config was not found at /config or /api/config'
  );
}

const RESUME_SPREAD_MS = 500;

class Client {
  private token = process.env.TSUZUNOWA_MIGRATION_TOKEN;
  private authenticated = false;
  private pathPrefix = '';
  readonly base: string;
  /** The largest single file this workspace accepts, when it caps one. */
  maxFileSize?: bigint;
  // How long this run has spent waiting out rate limits, so a caller can
  // tell a slow server apart from a slow migration.
  rateLimitWaits = 0;
  rateLimitWaitMs = 0;

  constructor(readonly target: Target) {
    this.base = '/client/v1/workspaces/' + target.workspaceId;
  }

  // The server counts every request of this account together, so once one is
  // refused the others would be too. They all hold until the limit is lifted,
  // and then start a little apart instead of arriving at the same instant.
  private pausedUntil = 0;

  private async pauseOver() {
    for (;;) {
      const left = this.pausedUntil - Date.now();
      if (left <= 0) return;
      await wait(left + Math.random() * RESUME_SPREAD_MS);
    }
  }

  private pause(waitMs: number) {
    const now = Date.now();
    const until = now + waitMs;
    const running = this.pausedUntil > now;
    // What was already on its way is refused as well: that is the same pause.
    this.rateLimitWaitMs += Math.max(
      0,
      until - (running ? this.pausedUntil : now)
    );
    this.pausedUntil = Math.max(this.pausedUntil, until);
    if (running) return;
    this.rateLimitWaits++;
    console.error(
      'Tsuzunowa rate limit. Continuing in ' +
        Math.ceil(waitMs / 1000) +
        ' seconds.'
    );
  }

  private async request(
    path: string,
    options: RequestInit = {},
    timeout = 120_000
  ) {
    assert(path.startsWith('/client/v1/'), 'Unexpected API route');
    const url = new URL(this.pathPrefix + path, this.target.apiUrl);
    assert.equal(url.origin, this.target.apiUrl, 'Unexpected API origin');
    const headers = new Headers(options.headers);
    if (this.token) headers.set('authorization', 'Bearer ' + this.token);
    for (let attempt = 0, full = false; ; attempt += full ? 0 : 1) {
      await this.pauseOver();
      const response = await fetch(url, {
        ...options,
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(timeout),
      });
      if (response.status !== 429) return response;
      // The server moves files away to make room, which can take as long as
      // sending them did. That is no reason to end the run.
      full = (await response.clone().text()).includes('"server_storage_low"');
      if (!full && attempt >= 3) return response;

      // The API rejects explicit 429s before dispatch. Ambiguous writes
      // are resumed from the checkpoint by the caller, never replayed here.
      const retryAfter = response.headers.get('retry-after');
      const seconds = retryAfter === null ? NaN : Number(retryAfter);
      const delay = Number.isFinite(seconds)
        ? seconds * 1000
        : retryAfter === null
          ? NaN
          : Date.parse(retryAfter) - Date.now();
      if (Number.isFinite(delay) && delay > 120_000) return response;
      await response.body?.cancel();
      const waitMs =
        Number.isFinite(delay) && delay >= 0 ? Math.max(1000, delay) : 60_000;
      if (!full) {
        this.pause(waitMs);
        continue;
      }
      // Only what needs room waits for it. The rest can go on.
      console.error(
        'Tsuzunowa is making room. Retrying in ' +
          Math.ceil(waitMs / 1000) +
          ' seconds.'
      );
      this.rateLimitWaits++;
      this.rateLimitWaitMs += waitMs;
      await wait(waitMs);
    }
  }

  private async json<T>(path: string, payload?: unknown): Promise<T> {
    const response = await this.request(
      path,
      payload === undefined
        ? {}
        : {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          }
    );
    if (!response.ok) {
      // The server says why it refused, and the reason is the whole
      // difference between a wrong password and an account that is not
      // allowed in yet. Carrying only the status throws that away.
      const reason = await response
        .text()
        .then((body) => {
          const parsed: unknown = JSON.parse(body);
          if (typeof parsed !== 'object' || parsed === null) return '';
          const { code, message } = parsed as {
            code?: unknown;
            message?: unknown;
          };
          return [code, message]
            .filter((part): part is string => typeof part === 'string')
            .join(': ');
        })
        .catch(() => '');
      throw new HttpError(
        'Tsuzunowa HTTP ' +
          response.status +
          ' at ' +
          this.pathPrefix +
          path +
          (reason ? ' - ' + reason : ''),
        response.status
      );
    }
    return response.json() as Promise<T>;
  }

  async connect(requireEdit: boolean) {
    this.pathPrefix = await discoverPathPrefix(this.target.apiUrl);
    if (!this.token) {
      const email = process.env.TSUZUNOWA_MIGRATION_EMAIL;
      const password = process.env.TSUZUNOWA_MIGRATION_PASSWORD;
      assert(
        email && password,
        'Set the migration token or email and password in the local environment.'
      );
      const login = await this.json<{ type: string; token?: string }>(
        '/client/v1/auth/email/login',
        { email, password }
      );
      assert(
        login.type === 'success' && login.token,
        'Tsuzunowa did not accept the login.'
      );
      this.token = login.token;
      this.authenticated = true;
    }
    const workspace = await this.json<{
      id: string;
      user: { id: string };
      maxFileSize?: string | null;
    }>(this.base + '/');
    assert.equal(workspace.id, this.target.workspaceId, 'Workspace mismatch');
    assert.equal(
      workspace.user.id,
      this.target.userId,
      'Workspace user mismatch'
    );
    this.maxFileSize =
      workspace.maxFileSize === undefined ||
      workspace.maxFileSize === null ||
      workspace.maxFileSize === ''
        ? undefined
        : BigInt(workspace.maxFileSize);
    const parent = await this.json<{ canEdit: boolean }>(
      this.base + '/page-shares/' + this.target.parentId
    );
    if (requireEdit)
      assert(parent.canEdit, 'The destination page is not editable.');
  }

  async disconnect() {
    if (!this.authenticated) return;
    const response = await this.request('/client/v1/auth/logout', {
      method: 'DELETE',
    });
    await response.body?.cancel();
    if (!response.ok)
      console.error('Tsuzunowa logout returned HTTP ' + response.status);
  }

  async mutate(mutations: Mutation[]) {
    const result = await this.json<{
      results: { id: string; status: number }[];
    }>(this.base + '/mutations/', { mutations });
    assert.deepEqual(
      result.results.map((item) => item.id),
      mutations.map((item) => item.id),
      'Unexpected mutation response'
    );
    return result.results;
  }

  async linkedRepair(candidate: NotionLinkedRepairInput, approval?: string) {
    return notionLinkedRepairResultSchema.parse(
      await this.repair('linked-view', candidate, approval)
    );
  }

  async repairFollowup(
    candidate: NotionRepairFollowupInput,
    approval?: string
  ) {
    return notionRepairFollowupResultSchema.parse(
      await this.repair('followup', candidate, approval)
    );
  }

  private async repair(
    endpoint: 'linked-view' | 'followup',
    candidate: NotionLinkedRepairInput | NotionRepairFollowupInput,
    approval?: string
  ) {
    const phase = approval ? 'apply' : 'preview';
    const response = await this.request(
      this.base + '/notion-repairs/' + endpoint + '/' + phase,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(approval ? { candidate, approval } : candidate),
      }
    );
    if (!response.ok) {
      const result = apiErrorOutputSchema.safeParse(
        await response.json().catch(() => null)
      );
      if (
        result.success &&
        (result.data.code === ApiErrorCode.Forbidden || response.status === 409)
      ) {
        throw new Error(result.data.message);
      }
      throw new Error('Notion repair returned HTTP ' + response.status);
    }
    return response.json();
  }

  snapshot(id: string, offset = 0) {
    return this.json<PageExportSnapshot>(
      this.base + '/page-shares/' + id + '/export?offset=' + offset
    );
  }

  /** The saved state of one node, or undefined when it is not shown to us. */
  async nodeState(id: string) {
    const { states } = await this.json<NodeStatesOutput>(
      this.base + '/node-states',
      { ids: [id] }
    );
    return states.find((state) => state.id === id);
  }

  /** The body of a page or row, with the state an update has to build on. */
  body(id: string) {
    return this.json<{
      revision: string | null;
      content: RichTextContent | null;
      state: string | null;
      mode: 'crdt' | 'shared';
    }>(this.base + '/bodies/' + id + '/snapshot');
  }

  async record(id: string): Promise<RecordMetadata | null> {
    const path = this.base + '/records/' + id;
    const response = await this.request(path);
    if (response.ok) return response.json() as Promise<RecordMetadata>;
    await response.body?.cancel();
    if (response.status === 404) return null;
    throw new Error('Tsuzunowa record read returned HTTP ' + response.status);
  }

  async updateRecord(
    id: string,
    databaseId: string,
    expected: RecordValues,
    next: RecordValues
  ) {
    const response = await this.request(this.base + '/records/' + id, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ databaseId, expected, next }),
    });
    await response.body?.cancel();
    if (response.status === 409) return false;
    if (response.status !== 204)
      throw new Error(
        'Tsuzunowa conditional record update returned HTTP ' + response.status
      );
    return true;
  }

  enrichmentDatabase(id: string, includeUsage = false) {
    return this.json<EnrichmentDatabase>(
      this.base +
        '/notion-enrichment/' +
        id +
        '?includeUsage=' +
        String(includeUsage)
    );
  }

  enrichmentMembers(id: string, emails: string[]) {
    return this.json<{ ids: (string | null)[] }>(
      this.base + '/notion-enrichment/' + id + '/members',
      { emails }
    );
  }

  async putEnrichment(databaseId: string, path: string, payload: object) {
    const response = await this.request(
      this.base + '/notion-enrichment/' + databaseId + path,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      }
    );
    await response.body?.cancel();
    if (response.status === 409) return false;
    assert.equal(
      response.status,
      204,
      'Tsuzunowa rejected the enrichment write'
    );
    return true;
  }

  /** Saves an image to be an icon and returns the ID it is given. */
  async uploadIcon(file: ArchiveFile, type: string) {
    const chunks: Buffer[] = [];
    for await (const chunk of await file.stream()) chunks.push(chunk as Buffer);
    const response = await this.request('/client/v1/avatars', {
      method: 'POST',
      headers: { 'content-type': type },
      body: Buffer.concat(chunks),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new HttpError(
        'Icon upload returned HTTP ' + response.status,
        response.status
      );
    }
    const { id } = (await response.json()) as { id?: unknown };
    assert(
      typeof id === 'string' && getIdType(id) === IdType.Avatar,
      'Unexpected icon upload response'
    );
    return id;
  }

  async download(id: string) {
    const response = await this.request(
      this.base + '/files/' + id,
      {},
      30 * 60_000
    );
    if (response.ok && response.body) return response.body;
    await response.body?.cancel();
    if (response.status === 400 || response.status === 404) return null;
    throw new HttpError(
      'Attachment read returned HTTP ' + response.status,
      response.status
    );
  }

  /** Whether the server holds this attachment's place but not its contents. */
  async awaitsContents(id: string) {
    const response = await this.request(this.base + '/files/' + id);
    if (response.status !== 400) {
      await response.body?.cancel();
      return false;
    }
    const { code } = (await response.json()) as { code?: unknown };
    return code === ApiErrorCode.FileNotReady;
  }

  async upload(
    row: PlannedFile,
    file: ArchiveFile,
    onLocation: (location: string) => void,
    deferVerification: boolean
  ) {
    const tus = this.base + '/files/' + row.id + '/tus';
    const version = { 'tus-resumable': '1.0.0' };
    let location = row.location ?? tus;
    let offset = 0;

    const create = async () => {
      const response = await this.request(tus, {
        method: 'POST',
        headers: {
          ...version,
          'upload-length': String(row.size),
        },
      });
      const header = response.headers.get('location');
      await response.body?.cancel();
      if (!response.ok || !header)
        throw new HttpError(
          'TUS creation returned HTTP ' + response.status,
          response.status
        );
      const url = new URL(header, this.target.apiUrl);
      // Reverse proxies may advertise a different host. Use only the expected route on the pinned API origin.
      const prefixedTus = this.pathPrefix + tus;
      const path =
        url.pathname === prefixedTus ||
        url.pathname.startsWith(prefixedTus + '/')
          ? url.pathname.slice(this.pathPrefix.length)
          : url.pathname;
      assert(
        (path === tus || path.startsWith(tus + '/')) &&
          !url.search &&
          !url.hash,
        'Unexpected TUS upload path'
      );
      // Checkpoints store the route relative to the API prefix.
      location = path;
      offset = 0;
      onLocation(location);
    };

    // A persisted intent can exist without a Location if the POST response was lost.
    if (!row.upload_started && !row.location) {
      await create();
    } else {
      const completed = await this.download(row.id);
      if (completed) {
        const expected = await sha256(await file.stream());
        assert.equal(
          await hashResponse(completed),
          expected,
          'Completed attachment differs from the ZIP: ' + row.path
        );
        return { hash: expected, verified: true };
      }
      const head = await this.request(location, {
        method: 'HEAD',
        headers: version,
      });
      if (head.ok) {
        offset = readOffset(head, row.size);
      } else if (head.status === 404 || head.status === 410) {
        await create();
      } else {
        throw new HttpError(
          'TUS offset request returned HTTP ' + head.status,
          head.status
        );
      }
    }

    const hash = createHash('sha256');
    let bytes = 0;
    const chunk = Buffer.allocUnsafe(FILE_UPLOAD_PART_SIZE);
    let filled = 0;
    let completedWithPatch = false;
    async function* chunks() {
      for await (const value of await file.stream()) {
        const source = Buffer.from(value);
        hash.update(source);
        const skip = Math.min(source.length, Math.max(0, offset - bytes));
        bytes += source.length;
        for (let start = skip; start < source.length; ) {
          const copied = source.copy(
            chunk,
            filled,
            start,
            start + chunk.length - filled
          );
          start += copied;
          filled += copied;
          if (filled === chunk.length) {
            yield chunk;
            filled = 0;
          }
        }
      }
      if (filled) yield chunk.subarray(0, filled);
    }
    for await (const data of chunks()) {
      const response = await this.request(location, {
        method: 'PATCH',
        headers: {
          ...version,
          'upload-offset': String(offset),
          'content-type': 'application/offset+octet-stream',
        },
        body: data,
      });
      const next = offset + data.length;
      const offsetHeader = response.headers.get('upload-offset');
      await response.body?.cancel();
      if (!response.ok)
        throw new HttpError(
          'TUS write returned HTTP ' + response.status + ' at offset ' + offset,
          response.status
        );
      assert(
        (offsetHeader !== null && Number(offsetHeader) === next) ||
          (offsetHeader === null && next === row.size),
        'Unexpected TUS response offset'
      );
      offset = next;
      completedWithPatch = next === row.size;
    }
    assert(
      bytes === row.size && offset === row.size,
      'Attachment size mismatch: ' + row.path
    );
    const expected = hash.digest('hex');
    if (deferVerification && completedWithPatch)
      return { hash: expected, verified: false };
    const readback = await this.download(row.id);
    assert(readback, 'The attachment is not available for readback.');
    assert.equal(
      await hashResponse(readback),
      expected,
      'Attachment SHA-256 mismatch: ' + row.path
    );
    return { hash: expected, verified: true };
  }
}

function readOffset(response: Response, size: number) {
  const raw = response.headers.get('upload-offset');
  assert(
    raw !== null && /^\d+$/.test(raw) && Number(raw) <= size,
    'Invalid TUS offset'
  );
  return Number(raw);
}

async function hashResponse(body: ReadableStream<Uint8Array>) {
  const hash = createHash('sha256');
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return hash.digest('hex');
    hash.update(value);
  }
}

export function creation(row: PlannedNode, parentId: string): Mutation {
  const planned = attributes(row);
  // Only the root node carries a placeholder parent: everything else is
  // already parented inside the plan.
  const attrs = {
    ...planned,
    parentId: bindParentId(planned.parentId, parentId),
  } as NodeAttributes;
  const doc = new YDoc();
  doc.update(getNodeModel(attrs.type).attributesSchema, attrs);
  const createdAt = new Date().toISOString();
  return {
    type: 'node.create',
    id: row.id,
    createdAt,
    data: {
      nodeId: row.id,
      updateId: generateId(IdType.Update),
      createdAt,
      data: doc.getEncodedState(),
    },
  };
}

export async function withClient<T>(
  target: Target,
  requireEdit: boolean,
  callback: (client: Client) => Promise<T>
) {
  const client = new Client(target);
  try {
    await client.connect(requireEdit);
    return await callback(client);
  } finally {
    await client
      .disconnect()
      .catch(() => console.error('Tsuzunowa logout could not be checked.'));
  }
}

export type ApplyProgress = {
  phase: 'nodes' | 'attachments' | 'documents' | 'pages';
  done: number;
  total: number;
  elapsedMs: number;
  // null until the phase has moved far enough to estimate from.
  remainingMs: number | null;
  rateLimitWaits: number;
  rateLimitWaitMs: number;
};

const PHASE_COUNTS = {
  nodes: 'SELECT count(*) total, coalesce(sum(created),0) done FROM nodes',
  attachments:
    'SELECT count(*) total, count(hash) done FROM files WHERE hash IS NOT NULL OR size <= ?',
  documents:
    'SELECT count(*) total, coalesce(sum(saved),0) done FROM body_updates',
} as const;

/** One report per interval, with the time left in the phase it is in. */
function progressReporter(
  client: Client,
  onProgress: ((progress: ApplyProgress) => void) | undefined,
  intervalMs: number,
  now: () => number
) {
  let reportedAt = 0;
  let phaseStart: { phase: string; at: number; done: number } | undefined;
  return (
    phase: ApplyProgress['phase'],
    count: () => { done: number; total: number }
  ) => {
    if (!onProgress) return;
    const at = now();
    if (at - reportedAt < intervalMs) return;
    reportedAt = at;
    const { total, done } = count();
    if (!phaseStart || phaseStart.phase !== phase)
      phaseStart = { phase, at, done };
    const moved = done - phaseStart.done;
    const spent = at - phaseStart.at;
    onProgress({
      phase,
      done,
      total,
      elapsedMs: spent,
      remainingMs:
        moved > 0 && spent > 0
          ? Math.round(((total - done) * spent) / moved)
          : null,
      rateLimitWaits: client.rateLimitWaits,
      rateLimitWaitMs: client.rateLimitWaitMs,
    });
  };
}

/**
 * An attachment left out by skipAttachmentsOver keeps its row, its ID and its
 * place on the page. Only the contents stay behind, so a later run with a
 * higher limit, or none, sends exactly these.
 */
const sendable = (skipOver: number | undefined) =>
  skipOver ?? Number.MAX_SAFE_INTEGER;

export function skippedAttachments(
  db: DatabaseSync,
  skipOver: number | undefined
) {
  if (skipOver === undefined) return [];
  return db
    .prepare(
      `SELECT files.id, files.path, files.size,
         json_extract(file.attrs, '$.name') name,
         files.owner pageId, page.path pagePath
       FROM files
       LEFT JOIN nodes file ON file.id=files.id
       LEFT JOIN nodes page ON page.id=files.owner
       WHERE files.hash IS NULL AND files.size > ?
       ORDER BY files.size DESC, files.path`
    )
    .all(skipOver) as {
    id: string;
    path: string;
    size: number;
    name: string | null;
    pageId: string;
    pagePath: string | null;
  }[];
}

/** An answer the server gave, carrying its status so a caller can judge it. */
export class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
  }
}

/**
 * Whether an error says "not now" rather than "not ever": a request that
 * never reached the server or died on the way back, and the statuses the
 * server uses for being busy or broken. A refusal with a reason - a bad
 * request, a missing node, anything the archive got wrong - is not here,
 * because repeating it would only waste the wait.
 */
export function transient(error: unknown): boolean {
  // request() already handles 429 and honours Retry-After. Once that policy
  // is exhausted, a short outer retry must not override the server's wait.
  if (error instanceof HttpError)
    return error.status >= 500 || error.status === 408;
  if (!(error instanceof Error)) return false;
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return true;
  // fetch wraps what the socket said; undici puts the code on the cause.
  const cause = (error as { cause?: unknown }).cause;
  const code =
    cause && typeof cause === 'object' && 'code' in cause
      ? String((cause as { code: unknown }).code)
      : undefined;
  return (
    code === 'ECONNRESET' ||
    code === 'ECONNREFUSED' ||
    code === 'EPIPE' ||
    code === 'ETIMEDOUT' ||
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    code === 'UND_ERR_SOCKET' ||
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    code === 'UND_ERR_HEADERS_TIMEOUT' ||
    code === 'UND_ERR_BODY_TIMEOUT'
  );
}

/**
 * A run of this size takes hours, and one lost connection used to end it.
 * The checkpoint made that recoverable but not automatic: somebody had to
 * notice and start it again, and starting again reads the whole archive to
 * hash it first. So wait and try the same piece of work once more.
 *
 * Only whole pieces of work are repeated, never single requests, and only
 * ones the server treats as repeatable: it answers a node it already has,
 * and an update it has already applied, with success, and an interrupted
 * attachment is resumed from the offset the server reports rather than sent
 * again from the start.
 */
export const RETRY_DELAYS = [2_000, 8_000, 30_000, 120_000];

export async function attempt<T>(
  what: string,
  delays: readonly number[],
  work: () => Promise<T>,
  stop: () => boolean = () => false
): Promise<T> {
  for (let tries = 0; ; tries++) {
    try {
      return await work();
    } catch (error) {
      const delay = delays[tries];
      if (delay === undefined || !transient(error) || stop()) throw error;
      console.error(
        'Tsuzunowa did not answer for ' +
          what +
          ' (' +
          (error instanceof Error ? error.message : String(error)) +
          '). Trying again in ' +
          Math.ceil(delay / 1000) +
          ' seconds.'
      );
      for (let remaining = delay; remaining > 0; remaining -= 1000) {
        await wait(Math.min(remaining, 1000));
        if (stop()) throw error;
      }
    }
  }
}

/**
 * Runs pieces of work side by side, starting the next one only when a slot
 * frees. `next` hands back the work to do, or nothing when there is none to
 * take yet; it is called from one place at a time and claims whatever it
 * takes, so two slots never get the same piece.
 *
 * The first refusal stops anything further being taken and is thrown once
 * the pieces already in the air have finished, so nothing is still running
 * behind a checkpoint or an archive that is about to close. That keeps the
 * promise a serial run made: whatever the checkpoint says is done is done,
 * and the same checkpoint can be resumed.
 */
export async function pool(
  concurrency: number,
  next: () => (() => Promise<void>) | undefined
) {
  const running = new Set<Promise<void>>();
  let failed = false;
  let refusal: unknown;
  try {
    while (!failed) {
      while (!failed && running.size < concurrency) {
        let work;
        try {
          work = next();
        } catch (error: unknown) {
          // Taking the next piece refused it outright, the way a row too
          // large for one request does. Treat it as this run's refusal, so
          // the pieces in the air are still drained before it is raised.
          failed = true;
          refusal = error;
          break;
        }
        if (!work) break;
        const task: Promise<void> = work()
          .catch((error: unknown) => {
            if (!failed) {
              failed = true;
              refusal = error;
            }
          })
          .finally(() => void running.delete(task));
        running.add(task);
      }
      if (!running.size) break;
      await Promise.race(running);
    }
  } finally {
    await Promise.all(running);
  }
  if (failed) throw refusal;
}

type PendingUpdate = {
  row_id: number;
  node_id: string;
  position: number;
  bytes: number;
  path: string;
};

/**
 * Gives the containers that show this image its ID, or reports them when the
 * server refused it. Call inside the commit that records the upload: a plan
 * that is resumed then has either both or neither.
 */
function settleCalloutIcons(db: DatabaseSync, path: string, avatar: string) {
  const waiting = db
    .prepare(
      `SELECT icon.node_id, node.path, json_group_array(icon.block_id) blocks
       FROM callout_icons icon JOIN nodes node ON node.id=icon.node_id
       WHERE icon.path=? AND icon.avatar IS NULL
       GROUP BY icon.node_id`
    )
    .all(path) as { node_id: string; path: string; blocks: string }[];
  if (!waiting.length) return;
  const blocks = waiting.map((node) => ({
    ...node,
    blocks: JSON.parse(node.blocks) as string[],
  }));
  db.prepare(
    'UPDATE callout_icons SET avatar=? WHERE path=? AND avatar IS NULL'
  ).run(avatar, path);
  if (!avatar) {
    const summary = meta<PlanSummary>(db, 'summary');
    assert(summary, 'The plan summary is missing.');
    (summary.calloutDifferences ??= []).push(
      ...blocks.flatMap((node) =>
        node.blocks.map(() => ({ path: node.path, code: 'callout-icon' }))
      )
    );
    summary.reservedNodes = recordReservations(db, summary);
    putMeta(db, 'summary', summary);
    return;
  }
  const append = db.prepare(
    `INSERT INTO body_updates(node_id, position, payload)
     SELECT ?, max(position)+1, ? FROM body_updates WHERE node_id=?`
  );
  for (const node of blocks) {
    const body = new YDoc(
      [...bodyMutations(db, node.node_id)].map(({ data }) => data.data)
    );
    const content = richTextContentSchema.parse(body.getObject());
    for (const id of node.blocks) {
      const block = content.blocks[id];
      assert(block, 'Missing planned container: ' + node.path);
      block.attrs = { ...block.attrs, icon: avatar };
    }
    const update = body.update(richTextContentSchema, content);
    assert(update, 'The icon changed nothing: ' + node.path);
    append.run(
      node.node_id,
      JSON.stringify(bodyMutation(node.node_id, update)),
      node.node_id
    );
  }
}

export async function applyPlan(
  db: DatabaseSync,
  client: Client,
  archive: ReadonlyMap<string, ArchiveFile>,
  batchSize: number,
  stop: () => boolean,
  maxOperations = Infinity,
  deferUploadVerification = false,
  uploadConcurrency = 4,
  mutationConcurrency = 4,
  onProgress?: (progress: ApplyProgress) => void,
  progressIntervalMs = 30_000,
  now: () => number = Date.now,
  retryDelays: readonly number[] = RETRY_DELAYS,
  beforeAttachments?: () => Promise<void>,
  skipOver?: number,
  onRemoved?: (file: { id: string; path: string }) => void
) {
  // Nothing is written from a plan whose ZIP checks were reused. The CLI
  // refuses such a run earlier; this is the gate on the writes themselves.
  requireVerifiedZipChecks(db);
  requireConsistentSources(db);
  bindDestination(db, client.target);
  // Everything but contents was already there when this run began, so people
  // may have been working in the pages since.
  const addsToFinishedImport = !db
    .prepare(
      `SELECT 1 WHERE EXISTS (SELECT 1 FROM nodes WHERE created=0)
       OR EXISTS (SELECT 1 FROM body_updates WHERE saved=0)`
    )
    .get();
  let operations = 0;
  // Read through the connection that is already open: a second connection
  // would block the run it is reporting on.
  const show = progressReporter(client, onProgress, progressIntervalMs, now);
  const report = (phase: keyof typeof PHASE_COUNTS) =>
    show(phase, () => {
      const { total, done } = db
        .prepare(PHASE_COUNTS[phase])
        .get(...(phase === 'attachments' ? [sendable(skipOver)] : []))!;
      return { total: Number(total), done: Number(done) };
    });
  const shouldStop = () => stop() || operations >= maxOperations;

  // The server names an icon when it receives it, and a page is written with
  // that name. So the icons go first, and the plan keeps what they were given.
  const nextIcon = db.prepare(
    `SELECT * FROM (SELECT path FROM icons WHERE avatar IS NULL ORDER BY rowid LIMIT 1)
     UNION ALL
     SELECT * FROM (SELECT path FROM callout_icons WHERE avatar IS NULL LIMIT 1)
     LIMIT 1`
  );
  const uploadedIcon = db.prepare(
    'SELECT avatar FROM uploaded_icons WHERE hash=?'
  );
  const keepUploadedIcon = db.prepare(
    'INSERT OR IGNORE INTO uploaded_icons(hash, avatar) VALUES (?, ?)'
  );
  const saveIcon = db.prepare('UPDATE icons SET avatar=? WHERE path=?');
  const useIcon = db.prepare(
    `UPDATE nodes SET attrs=json_set(attrs, '$.avatar', ?)
     WHERE created=0 AND id IN (SELECT node_id FROM icons WHERE path=?)`
  );
  while (!shouldStop()) {
    const path = nextIcon.get()?.path as string | undefined;
    if (path === undefined) break;
    const source = archive.get(path);
    const type = source && iconMimeType(path, source.size);
    assert(source && type, 'Icon changed in ZIP: ' + path);
    const hash = await sha256(await source.stream());
    const known = uploadedIcon.get(hash)?.avatar as string | undefined;
    // The server answers an image it cannot read with an error. The page is
    // worth more than its icon, so it goes on without one.
    const upload = () =>
      attempt(
        'an icon',
        retryDelays.slice(0, 2),
        () => client.uploadIcon(source, type),
        stop
      ).catch((error: unknown) => {
        if (
          !(error instanceof HttpError) ||
          ![400, 413, 415, 500].includes(error.status) ||
          stop()
        )
          throw error;
        console.error('Left out an icon: ' + path + ' (' + error.message + ')');
        return '';
      });
    const avatar = known ?? (await upload());
    commit(db, () => {
      keepUploadedIcon.run(hash, avatar);
      saveIcon.run(avatar, path);
      if (avatar) useIcon.run(avatar, path);
      settleCalloutIcons(db, path, avatar);
    });
    operations++;
  }

  // The planner writes a parent before its children, and the server refuses a
  // node whose parent it does not hold yet: it reads the parent's tree to
  // decide whether the node may be created at all, and an absent parent reads
  // as no permission. Serially, rowid order was enough. Side by side it is
  // not, because a batch still in the air has created nothing yet.
  //
  // So a node is only taken once no node still waiting to be sent is its
  // parent. Those nodes are the frontier: none of them is an ancestor of
  // another, so they can go up in any order, in any grouping, side by side.
  // A node in the air still counts as waiting, so its children stay behind it
  // until it has been recorded, and a resume recomputes the frontier from the
  // checkpoint rather than trusting where the last run stopped.
  const readyNodes = db.prepare(
    `SELECT id,path,parent_id,attrs FROM nodes WHERE created=0
       AND NOT EXISTS (
         SELECT 1 FROM nodes parent
         WHERE parent.id=nodes.parent_id AND parent.created=0
       )
     ORDER BY rowid LIMIT ?`
  );
  const created = db.prepare('UPDATE nodes SET created=1 WHERE id=?');
  // Ids taken by a slot that has not finished. They are still created=0, so
  // without this the next slot would read and send them a second time.
  const claimedNodes = new Set<string>();
  const timing =
    process.env.TSUZUNOWA_NODE_TIMING === '1'
      ? new NodePhaseTiming()
      : undefined;
  const initialWaits = client.rateLimitWaits;
  const takeNodes = () => {
    if (shouldStop() || nextIcon.get()) return undefined;
    const room = Math.min(
      batchSize,
      maxOperations - operations - claimedNodes.size
    );
    if (room <= 0) return undefined;
    // Past what the other slots hold, enough is read for a whole batch here:
    // the nodes they took are still created=0, so they are read and skipped.
    const selected = timing?.start('select');
    const rows = readyNodes.all(claimedNodes.size + batchSize) as PlannedNode[];
    selected?.();
    const encoded = timing?.start('encode');
    const batch: PlannedNode[] = [];
    const mutations: Mutation[] = [];
    let bytes = 0;
    for (const row of rows) {
      if (batch.length >= room) break;
      if (claimedNodes.has(row.id)) continue;
      const mutation = creation(row, client.target.parentId);
      const size = Buffer.byteLength(JSON.stringify(mutation));
      assert(
        size <= MUTATION_LIMIT,
        'A node exceeds the server mutation size: ' + row.path
      );
      if (bytes + size > MUTATION_LIMIT) break;
      batch.push(row);
      mutations.push(mutation);
      bytes += size;
    }
    encoded?.();
    if (!batch.length) return undefined;
    for (const row of batch) claimedNodes.add(row.id);
    return async () => {
      try {
        const received = timing?.start('mutate');
        const pending = attempt(
          'a batch of nodes',
          retryDelays,
          () => {
            if (timing) timing.attempts++;
            return client.mutate(mutations);
          },
          stop
        );
        const results = await (received ? pending.finally(received) : pending);
        const refused = results.findIndex(
          (result) => result.status !== 200 && result.status !== 201
        );
        const accepted = refused === -1 ? results : results.slice(0, refused);
        const saved = timing?.start('checkpoint');
        commit(db, () => {
          for (const result of accepted) created.run(result.id);
        });
        saved?.();
        operations += accepted.length;
        if (refused !== -1)
          throw new Error(
            'Could not create ' +
              batch[refused]!.path +
              ' (status ' +
              results[refused]!.status +
              '). Resume with the same checkpoint.'
          );
        // After the batch has been recorded, so the count is one a resume agrees with.
        report('nodes');
      } finally {
        for (const row of batch) claimedNodes.delete(row.id);
      }
    };
  };
  try {
    await pool(mutationConcurrency, takeNodes);
  } finally {
    timing?.report(
      operations,
      mutationConcurrency,
      client.rateLimitWaits - initialWaits
    );
  }
  await beforeAttachments?.();
  if (
    !shouldStop() &&
    db.prepare('SELECT 1 FROM nodes WHERE created=0 LIMIT 1').get()
  )
    throw new Error(
      'No pending node has a resolved parent. Inspect the checkpoint before resuming.'
    );

  const nextFiles = db.prepare(
    'SELECT * FROM files WHERE hash IS NULL AND size <= ? ORDER BY rowid LIMIT ?'
  );
  const startUpload = db.prepare(
    'UPDATE files SET upload_started=1 WHERE id=?'
  );
  const saveHash = db.prepare('UPDATE files SET hash=?, verified=? WHERE id=?');
  const saveLocation = db.prepare('UPDATE files SET location=? WHERE id=?');
  const forgetVerification = db.prepare(
    "DELETE FROM meta WHERE name='verification'"
  );

  const readFile = db.prepare('SELECT * FROM files WHERE id=?');

  const send = async (id: string) => {
    // Read the row again on every try. The last one may have written down
    // where the server put the upload, and that is what lets this one carry
    // on from the offset instead of sending the file from the start.
    const { hash, verified } = await attempt(
      'an attachment',
      retryDelays,
      async () => {
        const file = readFile.get(id) as PlannedFile;
        const source = archive.get(file.path);
        assert(
          source && source.size === file.size,
          'Attachment changed in ZIP: ' + file.path
        );
        startUpload.run(file.id);
        return client.upload(
          file,
          source,
          (location) => saveLocation.run(location, file.id),
          deferUploadVerification
        );
      },
      stop
    );
    commit(db, () => {
      saveHash.run(hash, Number(verified), id);
      // An earlier verification did not see this attachment.
      forgetVerification.run();
      forgetVerifyChecks(db);
    });
    operations++;
    report('attachments');
  };

  // Attachments go up side by side. One of them is two round trips to a
  // server that takes about a quarter of a second to answer, and nearly all
  // of that is the server thinking rather than bytes on the wire: waiting
  // for each one in turn leaves the link, and the rate limit, almost idle.
  // The statements above are synchronous, so the rows these record cannot
  // interleave; only the waiting overlaps.
  const uploading = new Set<string>();
  const removed = new Set<string>();
  await pool(uploadConcurrency, () => {
    if (shouldStop() || operations + uploading.size >= maxOperations)
      return undefined;
    const file = (
      nextFiles.all(
        sendable(skipOver),
        uploading.size + removed.size + 1
      ) as PlannedFile[]
    ).find((row) => !uploading.has(row.id) && !removed.has(row.id));
    if (!file) return undefined;
    report('attachments');
    uploading.add(file.id);
    return async () => {
      try {
        await send(file.id);
      } catch (error) {
        // Somebody deleted the page or the attachment after the import. That
        // must not keep the rest from arriving. It stays pending and is
        // named, because the server gives the same answer for a file this
        // account can no longer read.
        if (
          !addsToFinishedImport ||
          !(error instanceof HttpError) ||
          error.status !== 404
        )
          throw error;
        removed.add(file.id);
        onRemoved?.({ id: file.id, path: file.path });
      } finally {
        uploading.delete(file.id);
      }
    };
  });

  // Claim only a bounded request at a time. A later update for a document
  // becomes eligible once the current request has been durably recorded.
  // The active document IDs are excluded in SQLite, so a very long document
  // cannot prevent independent documents from filling the other slots.
  const readyBodyUpdates = db.prepare(
    'SELECT u.rowid row_id, u.node_id, u.position, length(CAST(u.payload AS BLOB)) bytes, n.path FROM body_updates u JOIN nodes n ON n.id=u.node_id WHERE u.saved=0 AND u.node_id NOT IN (SELECT value FROM json_each(?)) ORDER BY u.rowid LIMIT ?'
  );
  const readPayload = db.prepare(
    'SELECT payload FROM body_updates WHERE rowid=?'
  );
  const markSaved = db.prepare('UPDATE body_updates SET saved=1 WHERE rowid=?');
  const claimedDocuments = new Set<string>();
  let claimedUpdates = 0;
  const takeUpdates = () => {
    if (shouldStop()) return undefined;
    const room = Math.min(
      batchSize,
      maxOperations - operations - claimedUpdates
    );
    if (room <= 0) return undefined;
    // Read only sizes/identities until the request fits the byte budget.
    const rows = readyBodyUpdates.all(
      JSON.stringify([...claimedDocuments]),
      room
    ) as PendingUpdate[];
    const batch: PendingUpdate[] = [];
    const mutations: BodyMutation[] = [];
    let bytes = 0;
    for (const row of rows) {
      assert(
        row.bytes <= MUTATION_LIMIT,
        'An update exceeds the server mutation size: ' + row.path
      );
      if (bytes + row.bytes > MUTATION_LIMIT) break;
      const { payload } = readPayload.get(row.row_id) as { payload: string };
      batch.push(row);
      mutations.push(JSON.parse(payload) as BodyMutation);
      bytes += row.bytes;
    }
    if (!batch.length) return undefined;
    for (const row of batch) claimedDocuments.add(row.node_id);
    claimedUpdates += batch.length;
    return async () => {
      try {
        const results = await attempt(
          'a batch of document updates',
          retryDelays,
          () => client.mutate(mutations),
          stop
        );
        const refused = results.findIndex(
          (result) => result.status !== 200 && result.status !== 201
        );
        const accepted = refused === -1 ? results.length : refused;
        commit(db, () => {
          for (let saved = 0; saved < accepted; saved++)
            markSaved.run(batch[saved]!.row_id);
        });
        operations += accepted;
        if (refused !== -1) {
          const row = batch[refused]!;
          throw new Error(
            'Could not save update ' +
              (row.position + 1) +
              ' for ' +
              row.path +
              ' (status ' +
              results[refused]!.status +
              '). Resume with the same checkpoint.'
          );
        }
        report('documents');
      } finally {
        claimedUpdates -= batch.length;
        for (const row of batch) claimedDocuments.delete(row.node_id);
      }
    };
  };
  await pool(mutationConcurrency, takeUpdates);

  return operations;
}

export function progress(db: DatabaseSync, skipOver?: number) {
  const { nodes, created } = db
    .prepare(
      'SELECT count(*) nodes, coalesce(sum(created),0) created FROM nodes'
    )
    .get()!;
  const { documents, saved } = db
    .prepare(
      'SELECT count(*) documents, coalesce(sum(complete),0) saved FROM (SELECT min(saved) complete FROM body_updates GROUP BY node_id)'
    )
    .get()!;
  const { bodyUpdates, bodyUpdatesSaved } = db
    .prepare(
      'SELECT count(*) bodyUpdates, coalesce(sum(saved),0) bodyUpdatesSaved FROM body_updates'
    )
    .get()!;
  const { attachments, uploaded, attachmentsVerified } = db
    .prepare(
      'SELECT count(*) attachments, count(hash) uploaded, coalesce(sum(verified),0) attachmentsVerified FROM files'
    )
    .get()!;
  const { skipped, skippedBytes } = db
    .prepare(
      'SELECT count(*) skipped, coalesce(sum(size),0) skippedBytes FROM files WHERE hash IS NULL AND size > ?'
    )
    .get(sendable(skipOver))!;
  return {
    nodes,
    created,
    documents,
    saved,
    bodyUpdates,
    bodyUpdatesSaved,
    attachments,
    uploaded,
    attachmentsVerified,
    attachmentsPendingVerification:
      Number(uploaded) - Number(attachmentsVerified),
    // Named only when a limit is set, apart from what is pending or failed.
    ...(skipOver !== undefined && {
      attachmentsSkipped: Number(skipped),
      attachmentsSkippedBytes: Number(skippedBytes),
    }),
    complete:
      nodes === created &&
      documents === saved &&
      Number(attachments) === Number(uploaded) + Number(skipped),
  };
}

/** A page, row or database whose title is no longer the imported one. */
type EditedTitle = {
  path: string;
  id: string;
  imported: string;
  current: string;
};

// A tolerant check proves structure and attachments, not equality of changed
// bodies. Preserve that distinction in the same durable report readers use.
export function verificationReport(result: {
  editedBodies?: string[];
  addedNodes?: string[];
  editedIcons?: string[];
  editedTitles?: EditedTitle[];
  uncheckedIcons?: number;
}) {
  const editedBodies = result.editedBodies ?? [];
  const addedNodes = result.addedNodes ?? [];
  const editedIcons = result.editedIcons ?? [];
  const editedTitles = result.editedTitles ?? [];
  const uncheckedIcons = result.uncheckedIcons ?? 0;
  return {
    status:
      editedBodies.length ||
      addedNodes.length ||
      editedIcons.length ||
      editedTitles.length ||
      uncheckedIcons
        ? ('incomplete' as const)
        : ('verified' as const),
    bodyVerification: {
      mode: result.editedBodies ? 'allow-edited' : 'strict',
      mismatches: editedBodies,
    },
    hierarchyVerification: {
      mode: result.addedNodes ? 'allow-added' : 'strict',
      addedNodes,
    },
    iconVerification: {
      mode: result.editedIcons ? 'allow-edited' : 'strict',
      mismatches: editedIcons,
      unchecked: uncheckedIcons,
    },
    titleVerification: {
      mode: result.editedTitles ? 'allow-edited' : 'strict',
      mismatches: editedTitles,
    },
    differences: [
      ...editedTitles.map(({ path, id }) => ({
        code: 'title-comparison-mismatch',
        source: { path },
        destination: { id },
        message: 'Destination title differs from the saved import.',
      })),
      ...editedIcons.map((path) => ({
        code: 'icon-comparison-mismatch',
        source: { path },
        message: 'Destination icon differs from the saved import.',
      })),
      ...(uncheckedIcons
        ? [
            {
              code: 'icons-not-compared',
              count: uncheckedIcons,
              message:
                'This server does not say which icon a page has, so imported icons were not verified.',
            },
          ]
        : []),
      ...editedBodies.map((path) => ({
        code: 'body-comparison-mismatch',
        source: { path },
        message:
          'Destination body differs from the saved import; body equality was not verified.',
      })),
      ...addedNodes.map((id) => ({
        code: 'destination-node-added',
        destination: { id },
        message:
          'The destination holds a child not present in the saved import plan.',
      })),
    ],
  };
}

/** What the check of one page, row or database found, kept for a resume. */
type NodeCheck = {
  kind: 'pages' | 'databases' | 'records';
  icon?: 'same' | 'unchecked';
  editedBody?: true;
  editedIcon?: true;
  editedTitle?: EditedTitle;
  added?: string[];
};

export type VerifyOptions = {
  /** Pages, rows and databases read at once. */
  concurrency?: number;
  /** Attachments read at once. */
  downloads?: number;
  /**
   * Read every attachment back and compare its SHA-256. Without it only those
   * that apply never read back are, because the page itself already says
   * whether the server holds the contents.
   */
  checkAttachments?: boolean;
  /** Carry on from an unfinished verification of this checkpoint. */
  resume?: boolean;
  stop?: () => boolean;
  onProgress?: (progress: ApplyProgress) => void;
  progressIntervalMs?: number;
  retryDelays?: readonly number[];
  now?: () => number;
};

// A stopped process loses at most this much, and a disk sync for every page
// would cost more than reading it.
const KEEP_EVERY = 100;
const KEEP_EVERY_MS = 5_000;

export async function verifyPlan(
  db: DatabaseSync,
  client: Client,
  target: Target,
  rootId: string,
  // An import people have started working in is no longer the import that
  // was written: the editor rewrites a body the moment a page is opened, and
  // a row typed into an imported database is a child the import never made.
  // Holding verification to an untouched destination means a workspace in use
  // can never be verified again, and the work that asks for verification
  // first -- adding the saved views -- is shut out for good. Here that drift
  // is listed instead of ending the run. Nothing the import made may be gone,
  // and every other check still has to pass.
  allowEditedBodies = false,
  allowAddedNodes = false,
  skipOver?: number,
  {
    concurrency = 4,
    downloads = 4,
    checkAttachments = false,
    resume = false,
    stop = () => false,
    onProgress,
    progressIntervalMs = 30_000,
    retryDelays = RETRY_DELAYS,
    now = Date.now,
  }: VerifyOptions = {}
) {
  assert(progress(db, skipOver).complete, 'Finish apply before verification.');

  // A check made while edits were tolerated says less than a strict one, so a
  // strict verification does not build on it. The other way round is sound.
  type Started = { at: string; edited: boolean; added: boolean };
  const earlier = resume ? meta<Started>(db, 'verify-started') : undefined;
  const resumed =
    earlier &&
    (allowEditedBodies || !earlier.edited) &&
    (allowAddedNodes || !earlier.added)
      ? earlier
      : undefined;
  if (resumed)
    console.error(
      'Continuing the unfinished verification from ' +
        resumed.at +
        '. What it checked is not read again; use --from-start to read everything.'
    );
  commit(db, () => {
    if (!resumed) forgetVerifyChecks(db);
    putMeta(db, 'verify-started', {
      at: resumed?.at ?? new Date(now()).toISOString(),
      edited: allowEditedBodies,
      added: allowAddedNodes,
    } satisfies Started);
  });

  const children = db.prepare(
    "SELECT id FROM nodes WHERE parent_id=? AND json_extract(attrs,'$.type') IN ('page','database','record')"
  );
  const plannedNode = db.prepare('SELECT 1 FROM nodes WHERE id=?');
  const ownFiles = db.prepare(
    'SELECT id FROM files WHERE owner=? AND hash IS NOT NULL'
  );
  const addedNodes = new Set(
    db
      .prepare(
        "SELECT value FROM verify_checks, json_each(verify_checks.result, '$.added')"
      )
      .all()
      .map(({ value }) => String(value))
  );

  const parent = await client.snapshot(target.parentId);
  let parentPage = parent;
  while (
    !parentPage.children.some(({ id }) => id === rootId) &&
    parentPage.nextOffset !== null
  )
    parentPage = await client.snapshot(target.parentId, parentPage.nextOffset);
  assert(
    parentPage.children.some(({ id }) => id === rootId),
    'Imported root is missing from the destination parent.'
  );

  const keepCheck = db.prepare(
    'INSERT OR REPLACE INTO verify_checks VALUES (?, ?)'
  );
  const markVerified = db.prepare(
    'UPDATE files SET verified=1 WHERE id=? AND hash IS NOT NULL'
  );
  let found: { id: string; result: object; file: boolean }[] = [];
  let keptAt = now();
  const keep = () => {
    keptAt = now();
    if (!found.length) return;
    commit(db, () => {
      for (const { id, result, file } of found) {
        keepCheck.run(id, JSON.stringify(result));
        if (file) markVerified.run(id);
      }
    });
    found = [];
  };
  const passed = (id: string, result: object, file = false) => {
    found.push({ id, result, file });
    if (found.length >= KEEP_EVERY || now() - keptAt >= KEEP_EVERY_MS) keep();
  };

  const checkNode = async (row: PlannedNode): Promise<NodeCheck> => {
    const attrs = attributes(row);
    const snapshot = await client.snapshot(row.id);
    assert.equal(snapshot.kind, attrs.type, 'Node kind mismatch: ' + row.path);
    const check: NodeCheck = { kind: 'pages' };
    if ('name' in attrs && snapshot.name !== attrs.name) {
      // People rename a page as they change a body. A title that is not there
      // at all is not a rename.
      assert(
        allowEditedBodies && typeof snapshot.name === 'string',
        'Node title mismatch: ' + row.path
      );
      check.editedTitle = {
        path: row.path,
        id: row.id,
        imported: String(attrs.name),
        current: snapshot.name,
      };
    }
    const icon = 'avatar' in attrs ? (attrs.avatar ?? undefined) : undefined;
    if (!snapshot.transfer) {
      if (icon) check.icon = 'unchecked';
    } else if (snapshot.transfer.avatar === icon) {
      if (icon) check.icon = 'same';
    } else {
      // People change an icon as they change a body.
      assert(allowEditedBodies, 'Icon mismatch: ' + row.path);
      check.editedIcon = true;
    }
    let expected: YDoc | undefined;
    for (const update of bodyMutations(db, row.id)) {
      expected ??= new YDoc();
      // The bound updates were durably saved before the first write.
      expected.applyUpdate(update.data.data);
    }
    if (expected) {
      const body = expected.getObject();
      if (allowEditedBodies) {
        assert(
          richTextContentSchema.safeParse(snapshot.content).success,
          'Missing or invalid destination body: ' + row.path
        );
        try {
          assert.deepEqual(snapshot.content, body);
        } catch {
          check.editedBody = true;
        }
      } else {
        assert.deepEqual(snapshot.content, body, 'Body mismatch: ' + row.path);
      }
    }
    if (attrs.type === 'database') {
      assert.deepEqual(
        snapshot.fields,
        attrs.fields,
        'Database field mismatch: ' + row.path
      );
      assert.equal(snapshot.nameField, attrs.nameField?.name);
      check.kind = 'databases';
    } else if (attrs.type === 'record') {
      assert.deepEqual(
        snapshot.values,
        attrs.fields,
        'Record values differ: ' + row.path
      );
      check.kind = 'records';
    }

    const actual = new Set(snapshot.children.map(({ id }) => id));
    let offset = snapshot.nextOffset;
    while (offset !== null) {
      const page = await client.snapshot(row.id, offset);
      for (const { id } of page.children) actual.add(id);
      offset = page.nextOffset;
    }
    const planned = new Set(children.all(row.id).map(({ id }) => id));
    if (allowAddedNodes) {
      // People go on working: a row typed into an imported database is a
      // child the import never made. Everything the import did make still
      // has to be there -- only what has been added since is tolerated, and
      // it is counted so the growth is on the record.
      const missing = [...planned].filter((id) => !actual.has(id));
      assert.deepEqual(missing, [], 'Hierarchy mismatch: ' + row.path);
      const added = [...actual].filter((id) => !planned.has(id));
      if (added.length) check.added = added;
    } else {
      assert.deepEqual(actual, planned, 'Hierarchy mismatch: ' + row.path);
    }
    // The server names a file here only once it holds the contents, so this
    // is also what says that every attachment sent has arrived.
    const actualFiles = snapshot.files.map(({ id }) => id).sort();
    assert.deepEqual(
      actualFiles,
      ownFiles
        .all(row.id)
        .map(({ id }) => String(id))
        .sort(),
      'Attachment references differ: ' + row.path
    );
    // Last, and with nothing awaited after it: the pages read side by side
    // share this set, and a page read again must not meet its own children.
    for (const id of check.added ?? []) {
      // An imported node in the wrong parent is not a new child.
      assert(
        !plannedNode.get(id) && !addedNodes.has(id),
        'Hierarchy mismatch: ' + row.path
      );
      addedNodes.add(id);
    }
    return check;
  };

  const distrust = db.prepare('UPDATE files SET verified=0 WHERE id=?');
  const checkFile = async (row: PlannedFile) => {
    if (row.hash === null) {
      // Skipped on purpose, since apply is complete. What has to be there is
      // the place a later run puts the contents in.
      assert(
        await client.awaitsContents(row.id),
        'Missing place for a skipped attachment: ' + row.path
      );
      return;
    }
    const file = await client.download(row.id);
    const actual = file && (await hashResponse(file));
    // Whoever verifies next has to read this one again, asked to or not.
    if (actual !== row.hash) distrust.run(row.id);
    assert(actual, 'Missing attachment: ' + row.path);
    assert.equal(actual, row.hash, 'Attachment SHA-256 mismatch: ' + row.path);
  };

  const report = progressReporter(client, onProgress, progressIntervalMs, now);
  // Read a few rows ahead by position. The rows are not held in an open
  // statement, because what was found is written through the same connection.
  const each = async <T extends { row_id: number }>(
    phase: ApplyProgress['phase'],
    limit: number,
    from: string,
    parameters: (string | number)[],
    work: (row: T) => Promise<void>
  ) => {
    const unchecked =
      ' AND NOT EXISTS (SELECT 1 FROM verify_checks WHERE verify_checks.id=item.id)';
    const count = (extra: string) =>
      Number(
        db.prepare('SELECT count(*) n FROM ' + from + extra).get(...parameters)!
          .n
      );
    const total = count('');
    let done = total - count(unchecked);
    const read = db.prepare(
      'SELECT item.rowid row_id, item.* FROM ' +
        from +
        unchecked +
        ' AND item.rowid>? ORDER BY item.rowid LIMIT 100'
    );
    let ahead: T[] = [];
    let position = -1;
    let finished = false;
    const show = () => report(phase, () => ({ done, total }));
    if (total) show();
    await pool(limit, () => {
      if (stop()) return undefined;
      if (!ahead.length && !finished) {
        ahead = read.all(...parameters, position) as unknown as T[];
        finished = !ahead.length;
        position = ahead.at(-1)?.row_id ?? position;
      }
      const row = ahead.shift();
      if (!row) return undefined;
      return async () => {
        await work(row);
        done++;
        show();
      };
    });
    if (done < total)
      throw new Error(
        'Verification stopped. What was checked is kept: run verify again to continue.'
      );
  };

  try {
    await each<PlannedNode & { row_id: number }>(
      'pages',
      concurrency,
      "nodes item WHERE json_extract(item.attrs,'$.type') IN ('page','database','record')",
      [],
      async (row) =>
        passed(
          row.id,
          await attempt('a page', retryDelays, () => checkNode(row), stop)
        )
    );
    keep();
    await each<PlannedFile & { row_id: number }>(
      'attachments',
      downloads,
      // One already read in this verification counts even though it is now
      // marked as verified, or the total would shrink as the run went on.
      `files item WHERE (item.hash IS NULL OR item.verified=0 OR ?
         OR item.id IN (SELECT id FROM verify_checks))`,
      [Number(checkAttachments)],
      async (row) => {
        await attempt('an attachment', retryDelays, () => checkFile(row), stop);
        passed(row.id, {}, row.hash !== null);
      }
    );
  } finally {
    // Also after a refusal: what passed before it need not be read again.
    keep();
  }

  const files = db
    .prepare(
      `SELECT count(hash) sent, count(*)-count(hash) skipped,
         coalesce(sum(CASE WHEN hash IS NULL THEN size END),0) skippedBytes,
         count(CASE WHEN hash IS NOT NULL AND id IN (SELECT id FROM verify_checks) THEN 1 END) readBack
       FROM files`
    )
    .get()!;
  const counts = {
    pages: 0,
    databases: 0,
    records: 0,
    attachments: Number(files.sent),
    /** Those whose contents this verification compared, not just apply. */
    attachmentsReadBack: Number(files.readBack),
    ...(skipOver !== undefined && {
      attachmentsSkipped: Number(files.skipped),
      attachmentsSkippedBytes: Number(files.skippedBytes),
    }),
    icons: 0,
    /** Icons the import made, on a server too old to name a page's icon. */
    uncheckedIcons: 0,
    ...(allowEditedBodies
      ? {
          editedBodies: [] as string[],
          editedIcons: [] as string[],
          editedTitles: [] as EditedTitle[],
        }
      : {}),
    ...(allowAddedNodes ? { addedNodes: [] as string[] } : {}),
    // Part of this was read earlier, so it is not a view of one moment.
    ...(resumed && { checkedSince: resumed.at }),
  };
  for (const { path, result } of db
    .prepare(
      "SELECT nodes.path, verify_checks.result FROM nodes JOIN verify_checks ON verify_checks.id=nodes.id WHERE json_extract(verify_checks.result, '$.kind') IS NOT NULL ORDER BY nodes.rowid"
    )
    .iterate()) {
    const check = JSON.parse(String(result)) as NodeCheck;
    counts[check.kind]++;
    if (check.icon === 'same') counts.icons++;
    if (check.icon === 'unchecked') counts.uncheckedIcons++;
    if (check.editedBody) counts.editedBodies?.push(String(path));
    if (check.editedIcon) counts.editedIcons?.push(String(path));
    if (check.editedTitle) counts.editedTitles?.push(check.editedTitle);
    if (check.added) counts.addedNodes?.push(...check.added);
  }
  // Together, so hours of checking are never dropped without their result.
  commit(db, () => {
    putMeta(db, 'verification', counts);
    forgetVerifyChecks(db);
  });
  return counts;
}

/**
 * The attachments this workspace is too small to hold.
 *
 * A workspace can cap one file's size, and the server answers a larger
 * upload with a 400 that no amount of waiting turns into a yes. The plan
 * cannot know the cap - it never speaks to the server - so without this the
 * first anyone hears of it is a run that stops partway, after everything
 * cheaper has already been done.
 *
 * Largest first, because the question a reader has is how far over the cap
 * the worst one is.
 */
export function oversizedAttachments(
  db: DatabaseSync,
  maxFileSize: bigint | undefined,
  skipOver?: number
) {
  if (maxFileSize === undefined) return [];
  return db
    .prepare(
      'SELECT path, size, owner FROM files WHERE hash IS NULL AND size > ? AND size <= ? ORDER BY size DESC, path'
    )
    .all(maxFileSize, sendable(skipOver)) as {
    path: string;
    size: number;
    owner: string;
  }[];
}
