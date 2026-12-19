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
  getNodeModel,
  IdType,
  serverConfigSchema,
  type Mutation,
  type NodeAttributes,
  type PageExportSnapshot,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';

import { sha256, type ArchiveFile } from './archive';
import {
  attributes,
  bodyMutations,
  commit,
  type BodyMutation,
  type PlannedFile,
  type PlannedNode,
} from './checkpoint';
import { MUTATION_LIMIT } from './document-updates';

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

  constructor(private target: Target) {
    this.base = '/client/v1/workspaces/' + target.workspaceId;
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
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(url, {
        ...options,
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(timeout),
      });
      if (response.status !== 429 || attempt >= 3) return response;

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
      console.error(
        'Tsuzunowa rate limit. Retrying in ' +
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

  enrichmentDatabase(id: string) {
    return this.json<EnrichmentDatabase>(
      this.base + '/notion-enrichment/' + id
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

export function creation(row: PlannedNode): Mutation {
  const attrs = attributes(row);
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
  phase: 'nodes' | 'attachments' | 'documents';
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
  attachments: 'SELECT count(*) total, count(hash) done FROM files',
  documents:
    'SELECT count(*) total, coalesce(sum(saved),0) done FROM body_updates',
} as const;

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
  payload: string;
  path: string;
};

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
  retryDelays: readonly number[] = RETRY_DELAYS
) {
  let operations = 0;
  // One report per phase per interval, read through the connection that is
  // already open: a second connection would block the run it is reporting on.
  let reportedAt = 0;
  let phaseStart: { phase: string; at: number; done: number } | undefined;
  const report = (phase: ApplyProgress['phase'], force = false) => {
    if (!onProgress) return;
    const at = now();
    if (!force && at - reportedAt < progressIntervalMs) return;
    reportedAt = at;
    const { total, done } = db.prepare(PHASE_COUNTS[phase]).get()! as {
      total: number;
      done: number;
    };
    if (!phaseStart || phaseStart.phase !== phase)
      phaseStart = { phase, at, done: Number(done) };
    const moved = Number(done) - phaseStart.done;
    const spent = at - phaseStart.at;
    onProgress({
      phase,
      done: Number(done),
      total: Number(total),
      elapsedMs: spent,
      remainingMs:
        moved > 0 && spent > 0
          ? Math.round(((Number(total) - Number(done)) * spent) / moved)
          : null,
      rateLimitWaits: client.rateLimitWaits,
      rateLimitWaitMs: client.rateLimitWaitMs,
    });
  };
  const shouldStop = () => stop() || operations >= maxOperations;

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
  const takeNodes = () => {
    if (shouldStop()) return undefined;
    const room = Math.min(
      batchSize,
      maxOperations - operations - claimedNodes.size
    );
    if (room <= 0) return undefined;
    // Past what the other slots hold, enough is read for a whole batch here:
    // the nodes they took are still created=0, so they are read and skipped.
    const rows = readyNodes.all(claimedNodes.size + batchSize) as PlannedNode[];
    const batch: PlannedNode[] = [];
    const mutations: Mutation[] = [];
    let bytes = 0;
    for (const row of rows) {
      if (batch.length >= room) break;
      if (claimedNodes.has(row.id)) continue;
      const mutation = creation(row);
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
    if (!batch.length) return undefined;
    for (const row of batch) claimedNodes.add(row.id);
    return async () => {
      try {
        const results = await attempt(
          'a batch of nodes',
          retryDelays,
          () => client.mutate(mutations),
          stop
        );
        const refused = results.findIndex(
          (result) => result.status !== 200 && result.status !== 201
        );
        const accepted = refused === -1 ? results : results.slice(0, refused);
        commit(db, () => {
          for (const result of accepted) created.run(result.id);
        });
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
  await pool(mutationConcurrency, takeNodes);

  const nextFiles = db.prepare(
    'SELECT * FROM files WHERE hash IS NULL ORDER BY rowid LIMIT ?'
  );
  const startUpload = db.prepare(
    'UPDATE files SET upload_started=1 WHERE id=?'
  );
  const saveHash = db.prepare('UPDATE files SET hash=?, verified=? WHERE id=?');
  const saveLocation = db.prepare('UPDATE files SET location=? WHERE id=?');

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
    saveHash.run(hash, Number(verified), id);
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
  await pool(uploadConcurrency, () => {
    if (shouldStop() || operations + uploading.size >= maxOperations)
      return undefined;
    const file = (nextFiles.all(uploading.size + 1) as PlannedFile[]).find(
      (row) => !uploading.has(row.id)
    );
    if (!file) return undefined;
    report('attachments');
    uploading.add(file.id);
    return async () => {
      try {
        await send(file.id);
      } finally {
        uploading.delete(file.id);
      }
    };
  });

  // Updates are batched in rowid order. The server applies a batch in order,
  // so the positions of one document stay in sequence.
  //
  // A document larger than one mutation is planned as a chain of differences:
  // each one is read against the state the one before it left, so they have
  // to arrive in position order. The server queues work per document, so two
  // different documents never collide, but two slots sending one document
  // would. A slot therefore takes whole documents and nothing else, and sends
  // a document's updates one after another itself when they do not fit in a
  // single request.
  const readyBodyUpdates = db.prepare(
    'SELECT u.rowid row_id, u.node_id, u.position, u.payload, n.path FROM body_updates u JOIN nodes n ON n.id=u.node_id WHERE u.saved=0 ORDER BY u.rowid LIMIT ?'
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
    // Past what the other slots hold, enough is read for a whole batch here
    // and some of the next, so a document boundary can be seen: the updates
    // they took are still saved=0, so they are read and skipped.
    const rows = readyBodyUpdates.all(
      claimedUpdates + batchSize * 2
    ) as PendingUpdate[];
    // A document's updates sit next to each other in rowid order, so a run of
    // equal node_id is the whole of what is left of that document.
    const documents: PendingUpdate[][] = [];
    for (const row of rows) {
      if (claimedDocuments.has(row.node_id)) continue;
      const last = documents.at(-1);
      if (last && last[0]!.node_id === row.node_id) last.push(row);
      else documents.push([row]);
    }
    if (!documents.length) return undefined;
    const unit: PendingUpdate[] = [];
    let bytes = 0;
    for (const document of documents) {
      const size = document.reduce(
        (total, row) => total + Buffer.byteLength(row.payload),
        0
      );
      // The first document goes in whole however much of it was read: it is
      // this slot's alone, and the slot sends it in as many requests in a row
      // as it needs. What is left of a document too long to read at once
      // stays pending, and is taken up again once this slot lets it go.
      if (
        unit.length &&
        (unit.length + document.length > room || bytes + size > MUTATION_LIMIT)
      )
        break;
      unit.push(...document);
      bytes += size;
      if (unit.length >= room || bytes >= MUTATION_LIMIT) break;
    }
    if (!unit.length) return undefined;
    for (const row of unit) claimedDocuments.add(row.node_id);
    claimedUpdates += unit.length;
    return async () => {
      try {
        for (let index = 0; index < unit.length && !shouldStop(); ) {
          const batch: PendingUpdate[] = [];
          const mutations: BodyMutation[] = [];
          let sending = 0;
          while (index < unit.length && batch.length < batchSize) {
            const row = unit[index]!;
            const size = Buffer.byteLength(row.payload);
            assert(
              size <= MUTATION_LIMIT,
              'An update exceeds the server mutation size: ' + row.path
            );
            if (sending + size > MUTATION_LIMIT) break;
            batch.push(row);
            mutations.push(JSON.parse(row.payload) as BodyMutation);
            sending += size;
            index++;
          }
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
        }
      } finally {
        claimedUpdates -= unit.length;
        for (const row of unit) claimedDocuments.delete(row.node_id);
      }
    };
  };
  await pool(mutationConcurrency, takeUpdates);
  return operations;
}

export function progress(db: DatabaseSync) {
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
    complete:
      nodes === created && documents === saved && attachments === uploaded,
  };
}

export async function verifyPlan(
  db: DatabaseSync,
  client: Client,
  target: Target,
  rootId: string
) {
  assert(progress(db).complete, 'Finish apply before verification.');
  const counts = { pages: 0, databases: 0, records: 0, attachments: 0 };
  const children = db.prepare(
    "SELECT id FROM nodes WHERE parent_id=? AND json_extract(attrs,'$.type') IN ('page','database','record')"
  );
  const ownFiles = db.prepare('SELECT id FROM files WHERE owner=?');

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

  for (const row of db
    .prepare(
      "SELECT * FROM nodes WHERE json_extract(attrs,'$.type') IN ('page','database','record') ORDER BY rowid"
    )
    .iterate() as Iterable<PlannedNode>) {
    const attrs = attributes(row);
    const snapshot = await client.snapshot(row.id);
    assert.equal(snapshot.kind, attrs.type, 'Node kind mismatch: ' + row.path);
    if ('name' in attrs)
      assert.equal(
        snapshot.name,
        attrs.name,
        'Node title mismatch: ' + row.path
      );
    let expected: YDoc | undefined;
    for (const update of bodyMutations(db, row.id)) {
      expected ??= new YDoc();
      expected.applyUpdate(update.data.data);
    }
    if (expected)
      assert.deepEqual(
        snapshot.content,
        expected.getObject(),
        'Body mismatch: ' + row.path
      );
    if (attrs.type === 'database') {
      assert.deepEqual(
        snapshot.fields,
        attrs.fields,
        'Database field mismatch: ' + row.path
      );
      assert.equal(snapshot.nameField, attrs.nameField?.name);
      counts.databases++;
    } else if (attrs.type === 'record') {
      assert.deepEqual(
        snapshot.values,
        attrs.fields,
        'Record values differ: ' + row.path
      );
      counts.records++;
    } else counts.pages++;

    const actual = new Set(snapshot.children.map(({ id }) => id));
    let offset = snapshot.nextOffset;
    while (offset !== null) {
      const page = await client.snapshot(row.id, offset);
      for (const { id } of page.children) actual.add(id);
      offset = page.nextOffset;
    }
    assert.deepEqual(
      actual,
      new Set(children.all(row.id).map(({ id }) => id)),
      'Hierarchy mismatch: ' + row.path
    );
    const actualFiles = snapshot.files.map(({ id }) => id).sort();
    assert.deepEqual(
      actualFiles,
      ownFiles
        .all(row.id)
        .map(({ id }) => String(id))
        .sort(),
      'Attachment references differ: ' + row.path
    );
  }

  for (const row of db
    .prepare('SELECT * FROM files ORDER BY rowid')
    .iterate() as Iterable<PlannedFile>) {
    const file = await client.download(row.id);
    assert(file, 'Missing attachment: ' + row.path);
    assert.equal(
      await hashResponse(file),
      row.hash,
      'Attachment SHA-256 mismatch: ' + row.path
    );
    counts.attachments++;
  }
  db.exec('UPDATE files SET verified=1');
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
  maxFileSize: bigint | undefined
) {
  if (maxFileSize === undefined) return [];
  return db
    .prepare(
      'SELECT path, size, owner FROM files WHERE hash IS NULL AND size > ? ORDER BY size DESC, path'
    )
    .all(maxFileSize) as {
    path: string;
    size: number;
    owner: string;
  }[];
}
