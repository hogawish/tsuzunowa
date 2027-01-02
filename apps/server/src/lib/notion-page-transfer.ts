import type { Transaction } from 'kysely';

import {
  generateId,
  getNodeModel,
  hasWorkspaceRole,
  IdType,
  parseNotionSourceUrl,
  richTextContentSchema,
  type Node,
  type NotionPageComparison,
  type NotionPageOperation,
  type NotionPagePreview,
  type NotionPageTransferApi,
  type NotionPageTransferRequest,
  type NotionPageTransferResult,
  type RichTextContent,
} from '@colanode/core';
import {
  NotionRateError,
  type NotionApi,
} from '@colanode/notion-migration/notion-api';
import {
  comparePageSides,
  findPageRegion,
  insertLocalRegion,
  localPageSide,
  normalizeRuns,
  notionPageSide,
  notionRichText,
  pageHash,
  pageBaseline,
  planPageRegion,
  regionToNotion,
  replaceLocalSlot,
} from '@colanode/notion-migration/page-transfer';
import { NotionWriteError } from '@colanode/notion-migration/page-writer';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { config } from '@colanode/server/lib/config';
import { persistDocumentUpdate } from '@colanode/server/lib/documents';
import { eventBus } from '@colanode/server/lib/event-bus';
import {
  decryptNotionToken,
  encryptNotionToken,
} from '@colanode/server/lib/notion-migration-plan';
import { sourceApi } from '@colanode/server/lib/notion-migrations';
import {
  assertNotionUnrestricted,
  controlledNotionApi,
  controlledNotionPageWriter,
  probeNotionIdentity,
  readConnectionIdentity,
  secretVersion,
} from '@colanode/server/lib/notion-read-controls';
import {
  readRepairBody,
  readRepairNode,
  readRepairUser,
  repairDocumentState,
  NotionRepairError,
} from '@colanode/server/lib/notion-repair-context';
import type { AccountContext } from '@colanode/server/types/api';

type PreviewInput = Parameters<NotionPageTransferApi['preview']>[0];
type RegionPlan = ReturnType<typeof planPageRegion>;
// Provider envelopes are validated and reduced before persistence; the read API
// deliberately has no static response model for every Notion block version.
type ProviderBlock = {
  id: string;
  type: string;
  children?: ProviderBlock[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [key: string]: any;
};
export type PageReview = {
  comparison: NotionPageComparison;
  body: RichTextContent;
  tree: ProviderBlock[];
  preview?: NotionPagePreview;
  selection?: PreviewInput;
  plan?: RegionPlan;
  approvalId?: string;
};
type Step = {
  state: 'pending' | 'sending' | 'acknowledged' | 'completed' | 'uncertain';
  kind: 'update' | 'insert';
  targetId: string;
  body: Record<string, unknown>;
  beforeHash: string;
  resultIds?: string[];
  beforeIds?: string[];
  localBody?: RichTextContent;
  localRevision?: string | null;
  desiredHash?: string;
};
export type PageIntent = {
  closure?: { actorId: string; at: string; sourceResultVerified: false };
  deadline: string;
  account: AccountContext;
  version: number;
  reviewId: string;
  approvalId?: string;
  steps: Step[];
  completed: number;
  message: string | null;
  retryAt: string | null;
  expectedLocal: string;
  expectedNotion: string;
};
type Link = Awaited<ReturnType<typeof getLink>>;
const id = () => generateId(IdType.Job);
const expires = () => new Date(Date.now() + 15 * 60 * 1000);
const failure = (code: string, status: 403 | 409 = 409) =>
  new NotionRepairError(status, code);
/** Text is not copied into a locked page. Reading and sending it stay. */
const lockedPage = (node: Node) =>
  (node.type === 'page' || node.type === 'record') && node.locked
    ? 'This page is locked. Unlock it to copy text into it.'
    : null;
const active = [
  'ready',
  'running',
  'waiting',
  'uncertain',
  'partially-applied',
];
const json = (value: unknown) => JSON.stringify(value);
const uuid = (value: string) =>
  /^[0-9a-f]{32}$/i.test(value.replaceAll('-', ''))
    ? value.replaceAll('-', '').toLowerCase()
    : null;

async function getLink(workspaceId: string, pageId: string) {
  return database
    .selectFrom('notion_page_links')
    .selectAll()
    .where('workspace_id', '=', workspaceId)
    .where('page_id', '=', pageId)
    .executeTakeFirst();
}
async function access(
  trx: Transaction<DatabaseSchema>,
  workspaceId: string,
  pageId: string,
  account: AccountContext,
  lock = false
) {
  const user = await readRepairUser(trx, workspaceId, account, lock);
  if (!user) throw failure('Page connection unavailable.', 403);
  const ctx = { trx, user, lock };
  const value = await readRepairNode(ctx, pageId);
  if (
    !['page', 'record'].includes(value.node.type) ||
    !getNodeModel(value.node.type).canUpdateDocument({
      user,
      node: value.node,
      tree: value.nodes,
    })
  )
    throw failure('Page editing permission is required.', 403);
  return { ...value, ctx };
}
async function authorized(
  workspaceId: string,
  pageId: string,
  account: AccountContext,
  expected?: Link,
  lock = false,
  trx?: Transaction<DatabaseSchema>
) {
  const run = async (tx: Transaction<DatabaseSchema>) => {
    const a = await access(tx, workspaceId, pageId, account, lock);
    // Initial source delegation is deliberately restricted to Workspace admins.
    // It is not inferred from metadata or possession of a shared read bot.
    if (!hasWorkspaceRole(a.ctx.user.role, 'admin'))
      throw failure(
        'A Workspace administrator must approve this page connection.',
        403
      );
    const query = tx
      .selectFrom('notion_page_links')
      .selectAll()
      .where('workspace_id', '=', workspaceId)
      .where('page_id', '=', pageId);
    const link = await (lock ? query.forUpdate() : query).executeTakeFirst();
    if (
      link &&
      (link.actor_id !== a.ctx.user.id ||
        (expected &&
          (link.id !== expected.id || link.version !== expected.version)))
    )
      throw failure('Page source approval changed.', 403);
    if (link) {
      const connectionQuery = tx
        .selectFrom('notion_connections')
        .selectAll()
        .where('id', '=', link.connection_id)
        .where('workspace_id', '=', workspaceId)
        .where('enabled', '=', true);
      const connection = await (
        lock ? connectionQuery.forShare() : connectionQuery
      ).executeTakeFirst();
      if (
        !connection ||
        secretVersion(connection.secret) !== link.secret_version
      )
        throw failure('Source connection approval is no longer valid.', 403);
      const identity = await tx
        .selectFrom('notion_connection_identities')
        .selectAll()
        .where('connection_id', '=', link.connection_id)
        .where('secret_version', '=', link.secret_version)
        .executeTakeFirst();
      if (!identity || identity.external_workspace_id !== link.source_workspace)
        throw failure('Source identity must be revalidated.', 403);
      await assertNotionUnrestricted(identity, tx, lock);
    }
    return { ...a, link };
  };
  return trx ? run(trx) : database.transaction().execute(run);
}
/** Recovery delegates a newly chosen source under current local authority. It
 * does not grant access to an old actor's source, previews or journals. */
async function reapprovalAuthority(
  workspaceId: string,
  pageId: string,
  account: AccountContext,
  expected?: Link,
  match = false,
  lock = false,
  trx?: Transaction<DatabaseSchema>
) {
  const run = async (tx: Transaction<DatabaseSchema>) => {
    const a = await access(tx, workspaceId, pageId, account, lock);
    if (!hasWorkspaceRole(a.ctx.user.role, 'admin'))
      throw failure(
        'A Workspace administrator must approve this page connection.',
        403
      );
    const query = tx
      .selectFrom('notion_page_links')
      .selectAll()
      .where('workspace_id', '=', workspaceId)
      .where('page_id', '=', pageId);
    const link = await (lock ? query.forUpdate() : query).executeTakeFirst();
    if (
      match &&
      ((link?.id ?? null) !== (expected?.id ?? null) ||
        link?.version !== expected?.version)
    )
      throw failure('Page source approval changed.');
    return { ...a, link };
  };
  return trx ? run(trx) : database.transaction().execute(run);
}
const binding = (link: NonNullable<Link>) => ({
  id: link.id,
  pageId: link.page_id,
  connectionId: link.connection_id,
  sourcePageId: link.source_id,
  version: link.version,
});

function safeProviderBlock(block: ProviderBlock): ProviderBlock {
  if (!uuid(block.id) || typeof block.type !== 'string')
    throw failure('Invalid source block.');
  const raw = block[block.type] ?? {};
  const losses = new Set<string>();
  const text = (parts: unknown[]) => {
    const normalized = normalizeRuns(parts ?? [], 'notion');
    normalized.loss.forEach((loss) => losses.add(loss));
    // Preserve an unsupported-inline marker, without persisting signed URLs,
    // mention payloads, files or the provider's request/debug envelopes.
    return normalized.loss.includes('unsupported-inline')
      ? (parts ?? []).map((p: unknown) => {
          const v = p as {
            type?: string;
            plain_text?: string;
            text?: { content?: string };
          };
          return {
            type: v.type,
            plain_text: v.plain_text ?? v.text?.content ?? '',
          };
        })
      : notionRichText(normalized.runs);
  };
  const value: Record<string, unknown> = {};
  if (Array.isArray(raw.rich_text)) value.rich_text = text(raw.rich_text);
  if (Array.isArray(raw.caption)) value.caption = text(raw.caption);
  if (Array.isArray(raw.cells)) value.cells = raw.cells.map(text);
  if (typeof raw.checked === 'boolean') value.checked = raw.checked;
  if (typeof raw.color === 'string') value.color = raw.color;
  if (raw.icon?.type === 'emoji')
    value.icon = { type: 'emoji', emoji: raw.icon.emoji };
  else if (raw.icon) value.icon = { type: 'unsupported' };
  return {
    id: block.id,
    type: block.type,
    last_edited_time: block.last_edited_time,
    has_children: !!block.has_children,
    parent: block.parent,
    migrationDifferences: [...losses],
    [block.type]: value,
  };
}
async function sourcePage(api: NotionApi, sourceId: string) {
  const page = await api.get('/pages/' + sourceId);
  if (
    page.object !== 'page' ||
    uuid(page.id) !== sourceId ||
    page.archived ||
    page.in_trash
  )
    throw failure('Source page unavailable.', 403);
  let count = 0,
    bytes = 0;
  const owned = async (
    parentId: string,
    depth: number
  ): Promise<ProviderBlock[]> => {
    if (depth > 32) throw failure('Page exceeds the supported nesting limit.');
    const result: ProviderBlock[] = [];
    for await (const raw of api.paginate('/blocks/' + parentId + '/children')) {
      if (++count > 2000)
        throw failure('Page exceeds the 2,000-block review limit.');
      const parent = raw.parent;
      if (
        !parent ||
        uuid(parent.block_id ?? parent.page_id ?? '') !== uuid(parentId)
      )
        throw failure('Source child ownership changed.');
      const block = safeProviderBlock(raw);
      // Reference/child resources remain a visible placeholder. Never widen
      // the source by following a child page, DB or synced mirror.
      if (
        raw.has_children &&
        ![
          'child_page',
          'child_database',
          'synced_block',
          'link_to_page',
        ].includes(raw.type)
      )
        block.children = await owned(raw.id, depth + 1);
      bytes += Buffer.byteLength(json(block));
      if (bytes > 2 * 1024 * 1024)
        throw failure('Page exceeds the review size limit.');
      result.push(block);
    }
    return result;
  };
  const title = Object.values(page.properties ?? {}).find(
    (v) => (v as { type?: string }).type === 'title'
  );
  const safePage = {
    id: page.id,
    object: 'page',
    last_edited_time: page.last_edited_time,
    parent: page.parent,
    properties: {
      title: {
        type: 'title',
        title: (title as { title?: unknown[] })?.title ?? [],
      },
    },
  };
  const tree = await owned(sourceId, 0);
  // The title also uses the same bounded rich-text reduction.
  safePage.properties.title.title = (
    safePage.properties.title.title as {
      plain_text?: string;
      text?: { content?: string };
    }[]
  ).map((t) => ({ plain_text: t.plain_text ?? t.text?.content ?? '' }));
  return { side: notionPageSide(safePage, tree), tree };
}
async function snapshot(
  workspaceId: string,
  pageId: string,
  account: AccountContext,
  link: NonNullable<Link>
) {
  const guard = () =>
    authorized(workspaceId, pageId, account, link).then(() => {});
  const local = await database.transaction().execute(async (trx) => {
    const a = await authorized(workspaceId, pageId, account, link, false, trx);
    const body = await readRepairBody(a.ctx, pageId);
    if (Buffer.byteLength(json(body.content)) > 2 * 1024 * 1024)
      throw failure('Page exceeds the review size limit.');
    return {
      body: body.content,
      side: localPageSide(
        pageId,
        'name' in a.node ? (a.node.name ?? 'Page') : 'Page',
        body.revision,
        body.content
      ),
    };
  });
  const remote = await sourcePage(
    await sourceApi(link.connection_id, workspaceId, guard),
    link.source_id
  );
  await guard();
  const comparison: NotionPageComparison = {
    id: id(),
    binding: binding(link),
    local: local.side,
    notion: remote.side,
    pairs: [],
    differences: [...local.side.differences, ...remote.side.differences],
    createdAt: new Date().toISOString(),
    expiresAt: expires().toISOString(),
    page: comparePageSides(local.side, remote.side, link.baseline),
  };
  if (link.baseline?.at)
    comparison.page.reference = {
      kind: 'last-comparison',
      at: link.baseline.at,
    };
  return {
    comparison,
    body: local.body,
    tree: remote.tree,
  } satisfies PageReview;
}
async function saveReview(
  link: NonNullable<Link>,
  data: PageReview,
  kind: string,
  db = database
) {
  const serialized = json(data);
  if (Buffer.byteLength(serialized) > 8 * 1024 * 1024)
    throw failure('Review exceeds the size limit.');
  await db
    .insertInto('notion_page_reviews')
    .values({
      id: data.preview?.id ?? data.comparison.id,
      link_id: link.id,
      actor_id: link.actor_id,
      kind,
      data: serialized,
      expires_at: new Date(
        data.preview?.expiresAt ?? data.comparison.expiresAt
      ),
    })
    .execute();
  await db
    .deleteFrom('notion_page_reviews')
    .where('link_id', '=', link.id)
    .where('actor_id', '=', link.actor_id)
    .where(
      'id',
      'not in',
      db
        .selectFrom('notion_page_reviews')
        .select('id')
        .where('link_id', '=', link.id)
        .where('actor_id', '=', link.actor_id)
        .orderBy('expires_at', 'desc')
        .orderBy('id', 'desc')
        .limit(8)
    )
    .execute();
}
async function review(link: NonNullable<Link>, reviewId: string, kind: string) {
  const row = await database
    .selectFrom('notion_page_reviews')
    .selectAll()
    .where('id', '=', reviewId)
    .where('link_id', '=', link.id)
    .where('actor_id', '=', link.actor_id)
    .where('kind', '=', kind)
    .executeTakeFirst();
  if (
    !row ||
    row.expires_at.getTime() < Date.now() ||
    row.data.comparison.binding.version !== link.version
  )
    throw failure('Review expired; compare the pages again.');
  return row.data;
}
async function fresh(
  link: NonNullable<Link>,
  account: AccountContext,
  old: PageReview
) {
  const next = await snapshot(link.workspace_id, link.page_id, account, link);
  if (
    next.comparison.local.fingerprint !== old.comparison.local.fingerprint ||
    next.comparison.local.revision !== old.comparison.local.revision ||
    next.comparison.notion.fingerprint !== old.comparison.notion.fingerprint
  )
    throw failure('The pages changed after this preview. Compare them again.');
  return next;
}
function operationSummary(row: {
  id: string;
  preview_id: string;
  status: string;
  data: PageIntent;
}): NotionPageOperation {
  return {
    id: row.id,
    previewId: row.preview_id,
    status: row.status as NotionPageOperation['status'],
    completed: row.data.completed,
    total: row.data.steps.length,
    retryAt: row.data.retryAt,
    message: row.data.message,
    differences: [],
  };
}
async function eraseApprovals(linkId: string) {
  await database
    .updateTable('notion_page_approvals')
    .set({ secret: null })
    .where('link_id', '=', linkId)
    .execute();
}
function minimizeIntent(intent: PageIntent, terminal: boolean) {
  for (const step of intent.steps)
    if (terminal || step.state === 'completed') {
      step.desiredHash ??= pageHash(step.localBody ?? step.body);
      delete step.localBody;
      delete step.beforeIds;
      step.body = {};
    }
}

export async function runNotionPageTransfer(
  workspaceId: string,
  pageId: string,
  account: AccountContext,
  request: NotionPageTransferRequest
): Promise<NotionPageTransferResult> {
  await cleanExpiredPageCredentials();
  let a;
  try {
    a = ['state', 'link', 'close-pending'].includes(request.action)
      ? await reapprovalAuthority(workspaceId, pageId, account)
      : await authorized(workspaceId, pageId, account);
  } catch (error) {
    const link = await getLink(workspaceId, pageId);
    if (
      link &&
      (await database
        .selectFrom('users')
        .select('id')
        .where('id', '=', link.actor_id)
        .where('account_id', '=', account.id)
        .executeTakeFirst())
    )
      await eraseApprovals(link.id);
    throw error;
  }
  const link = a.link;
  if (request.action === 'state') {
    let usable = !!link;
    if (link)
      try {
        await authorized(workspaceId, pageId, account, link);
      } catch {
        usable = false;
      }
    const recent =
      link && usable
        ? await database
            .selectFrom('notion_page_operations')
            .selectAll()
            .where('link_id', '=', link.id)
            .where('actor_id', '=', a.ctx.user.id)
            .orderBy('created_at', 'desc')
            .limit(10)
            .execute()
        : [];
    const pending =
      link && !usable
        ? await database
            .selectFrom('notion_page_operations')
            .select(['id', 'status', 'lease_until'])
            .where('link_id', '=', link.id)
            .where('status', 'in', active)
            .executeTakeFirst()
        : undefined;
    const pendingLease = pending
      ? await database
          .selectFrom('notion_page_source_leases')
          .select('source_id')
          .where('operation_id', '=', pending.id)
          .where('expires_at', '>', new Date())
          .executeTakeFirst()
      : undefined;
    const metadata = 'metadata' in a.node ? a.node.metadata : undefined;
    const raw = metadata?.['notion.url'];
    const parsed = typeof raw === 'string' ? parseNotionSourceUrl(raw) : null;
    const sourceId =
      parsed?.id ??
      (typeof metadata?.['notion.id'] === 'string'
        ? uuid(metadata['notion.id'])
        : null);
    return {
      binding: link && usable ? binding(link) : null,
      candidates: sourceId
        ? [
            {
              id: sourceId,
              url: 'https://www.notion.so/' + sourceId,
              reason:
                'Stored source; explicit administrator approval is still required.',
            },
          ]
        : [],
      canEdit: true,
      canCompare: usable,
      canLink: true,
      requiresSourceApproval: !!link && !usable,
      canApprovePush: usable && !!config.notionMigration.encryptionKey,
      localPending: false,
      pendingTransfer: pending
        ? {
            id: pending.id,
            status: pending.status as NotionPageOperation['status'],
            canClose:
              pending.status !== 'running' &&
              !(
                pending.lease_until &&
                pending.lease_until.getTime() > Date.now()
              ) &&
              !pendingLease,
          }
        : undefined,
      recentOperations: recent
        .filter((row) => row.data.version === link?.version)
        .map(operationSummary),
    };
  }
  if (request.action === 'close-pending') {
    if (!request.input.confirmUnverified)
      throw failure(
        'Explicit confirmation of an unverified result is required.'
      );
    await database.transaction().execute(async (trx) => {
      const current = await reapprovalAuthority(
        workspaceId,
        pageId,
        account,
        link,
        true,
        true,
        trx
      );
      if (!current.link)
        throw failure('No unresolved transfer is available.', 403);
      const operation = await trx
        .selectFrom('notion_page_operations')
        .selectAll()
        .where('id', '=', request.input.operationId)
        .where('link_id', '=', current.link.id)
        .where('status', 'in', active)
        .forUpdate()
        .executeTakeFirst();
      if (!operation)
        throw failure('No unresolved transfer is available.', 403);
      const sourceLease = await trx
        .selectFrom('notion_page_source_leases')
        .select('source_id')
        .where('operation_id', '=', operation.id)
        .where('expires_at', '>', new Date())
        .forUpdate()
        .executeTakeFirst();
      if (
        operation.status === 'running' ||
        (operation.lease_until &&
          operation.lease_until.getTime() > Date.now()) ||
        sourceLease
      )
        throw failure(
          'A transfer may still be sending a request. Wait until it stops before closing it.'
        );
      operation.data.closure = {
        actorId: current.ctx.user.id,
        at: new Date().toISOString(),
        sourceResultVerified: false,
      };
      operation.data.message =
        'Closed by a current page administrator without verifying the external result. No request was resent or undone; unconfirmed steps remain unconfirmed.';
      operation.data.retryAt = null;
      minimizeIntent(operation.data, true);
      await trx
        .updateTable('notion_page_operations')
        .set({
          status: 'closed',
          generation: operation.generation + 1,
          data: json(operation.data),
          lease_until: null,
        })
        .where('id', '=', operation.id)
        .where('generation', '=', operation.generation)
        .execute();
      await trx
        .updateTable('notion_page_approvals')
        .set({ secret: null })
        .where('link_id', '=', current.link.id)
        .execute();
      await trx
        .deleteFrom('notion_page_source_leases')
        .where('operation_id', '=', operation.id)
        .execute();
    });
    return runNotionPageTransfer(workspaceId, pageId, account, {
      action: 'state',
    });
  }
  if (request.action === 'link') {
    const source =
      uuid(request.input.source) ??
      parseNotionSourceUrl(request.input.source)?.id;
    if (!source || !request.input.confirm)
      throw failure('Choose an explicit Notion page.');
    if (
      link &&
      (await database
        .selectFrom('notion_page_operations')
        .select('id')
        .where('link_id', '=', link.id)
        .where('status', 'in', active)
        .executeTakeFirst())
    )
      throw failure(
        'Resolve the existing operation before changing the source.'
      );
    const connection = await database
      .selectFrom('notion_connections')
      .selectAll()
      .where('id', '=', request.input.connectionId)
      .where('workspace_id', '=', workspaceId)
      .where('enabled', '=', true)
      .executeTakeFirst();
    if (!connection) throw failure('Connection unavailable.', 403);
    const identity = await readConnectionIdentity(
      connection.id,
      connection.secret
    );
    if (!identity?.bot_id || !identity.external_workspace_id)
      throw failure(
        'Revalidate a Workspace-bound connection before linking a page.'
      );
    const api = await sourceApi(connection.id, workspaceId, async () => {
      await reapprovalAuthority(workspaceId, pageId, account, link, true);
    });
    await sourcePage(api, source);
    await database.transaction().execute(async (trx) => {
      const current = await reapprovalAuthority(
        workspaceId,
        pageId,
        account,
        link,
        true,
        true,
        trx
      );
      const c = await trx
        .selectFrom('notion_connections')
        .selectAll()
        .where('id', '=', connection.id)
        .where('workspace_id', '=', workspaceId)
        .where('enabled', '=', true)
        .forShare()
        .executeTakeFirst();
      if (
        (current.link?.id ?? null) !== (link?.id ?? null) ||
        current.link?.version !== link?.version
      )
        throw failure('Page source approval changed.');
      if (
        current.link &&
        (await trx
          .selectFrom('notion_page_operations')
          .select('id')
          .where('link_id', '=', current.link.id)
          .where('status', 'in', active)
          .executeTakeFirst())
      )
        throw failure(
          'Resolve the existing operation before changing the source.'
        );
      if (c?.secret !== connection.secret) throw failure('Connection changed.');
      const currentIdentity = await trx
        .selectFrom('notion_connection_identities')
        .selectAll()
        .where('connection_id', '=', connection.id)
        .where('secret_version', '=', secretVersion(connection.secret))
        .forShare()
        .executeTakeFirst();
      if (
        currentIdentity?.bot_id !== identity.bot_id ||
        currentIdentity.external_workspace_id !== identity.external_workspace_id
      )
        throw failure('Connection identity changed.');
      const fields = {
        actor_id: current.ctx.user.id,
        connection_id: connection.id,
        secret_version: secretVersion(connection.secret),
        source_id: source,
        source_workspace: identity.external_workspace_id!,
        baseline: 'null',
      };
      if (current.link) {
        await trx
          .updateTable('notion_page_links')
          .set({ ...fields, version: current.link.version + 1 })
          .where('id', '=', current.link.id)
          .execute();
        await trx
          .updateTable('notion_page_approvals')
          .set({ secret: null })
          .where('link_id', '=', current.link.id)
          .execute();
      } else
        await trx
          .insertInto('notion_page_links')
          .values({
            id: id(),
            workspace_id: workspaceId,
            page_id: pageId,
            ...fields,
          })
          .execute();
    });
    return runNotionPageTransfer(workspaceId, pageId, account, {
      action: 'state',
    });
  }
  if (!link) throw failure('Link this page explicitly first.');
  if (request.action === 'compare') {
    const data = await snapshot(workspaceId, pageId, account, link);
    await database.transaction().execute(async (trx) => {
      await authorized(workspaceId, pageId, account, link, true, trx);
      await saveReview(link, data, 'comparison', trx);
      await trx
        .updateTable('notion_page_links')
        .set({
          baseline: json({
            ...pageBaseline(data.comparison.local, data.comparison.notion),
            kind: 'observed',
            at: data.comparison.createdAt,
          }),
        })
        .where('id', '=', link.id)
        .where('version', '=', link.version)
        .execute();
    });
    return data.comparison;
  }
  if (request.action === 'pair' || request.action === 'baseline')
    throw failure(
      'Use the page comparison and choose a visible source and destination.'
    );
  if (request.action === 'approve-push') {
    const old = await review(link, request.input.comparisonId, 'comparison');
    await fresh(link, account, old);
    if (!request.input.confirmSourceWrite)
      throw failure('Explicit source write approval is required.');
    const identity = await probeNotionIdentity(request.input.token);
    if (
      !identity.bot_id ||
      identity.external_workspace_id !== link.source_workspace
    )
      throw failure(
        'The write connection must identify the same Notion Workspace.'
      );
    await sourcePage(
      controlledNotionApi(request.input.token, identity, async () => {
        await authorized(workspaceId, pageId, account, link);
      }),
      link.source_id
    );
    const approvalId = id(),
      until = expires(),
      key = config.notionMigration.encryptionKey;
    if (!key) throw failure('Notion credential storage is unavailable.');
    await database.transaction().execute(async (trx) => {
      await authorized(workspaceId, pageId, account, link, true, trx);
      await trx
        .updateTable('notion_page_approvals')
        .set({ secret: null })
        .where('link_id', '=', link.id)
        .execute();
      await trx
        .insertInto('notion_page_approvals')
        .values({
          id: approvalId,
          link_id: link.id,
          actor_id: link.actor_id,
          version: link.version,
          identity: json(identity),
          account: json(account),
          secret: encryptNotionToken(request.input.token, key, workspaceId),
          expires_at: until,
        })
        .execute();
    });
    return {
      id: approvalId,
      sourcePageId: link.source_id,
      pageId,
      workspaceName: null,
      expiresAt: until.toISOString(),
    };
  }
  if (request.action === 'preview') {
    const data = await review(link, request.input.comparisonId, 'comparison');
    await fresh(link, account, data);
    let plan: RegionPlan | undefined,
      blockedReason: string | null = null;
    try {
      plan = planPageRegion(data.comparison, request.input);
      if (request.input.placement !== 'replace') {
        if (request.input.direction === 'push') regionToNotion(plan.source);
        else
          insertLocalRegion(
            data.body,
            pageId,
            plan.source,
            plan.target?.id ?? null,
            request.input.placement,
            () => generateId(IdType.Block)
          );
      }
    } catch (error) {
      blockedReason =
        error instanceof Error ? error.message : 'Unsupported region.';
    }
    const previewId = id(),
      requiresPushApproval = request.input.direction === 'push';
    if (
      requiresPushApproval &&
      !(await validApproval(link, request.input.pushApprovalId))
    )
      blockedReason =
        'Approve a temporary write connection for this source page.';
    if (!requiresPushApproval) {
      const { node } = await authorized(workspaceId, pageId, account, link);
      blockedReason = lockedPage(node) ?? blockedReason;
    }
    const preview: NotionPagePreview = {
      id: previewId,
      comparisonId: data.comparison.id,
      expiresAt: expires().toISOString(),
      changes: plan
        ? [
            {
              id: previewId,
              selection: {
                direction: request.input.direction,
                mode:
                  request.input.placement === 'replace' ? 'update' : 'append',
                sourceOutlineId: request.input.sourceOutlineId,
                editedText: request.input.editedText,
              },
              before: plan.before,
              after: plan.after,
              targetSlotId: plan.target?.slotId ?? null,
              differences: [],
            },
          ]
        : [],
      differences: data.comparison.differences,
      canApply: !blockedReason,
      blockedReason,
      requiresPushApproval,
      requiresExternalRaceAcknowledgement: requiresPushApproval,
      direction: request.input.direction,
      beforeText: plan?.before ?? '',
      afterText: plan?.after ?? '',
      sourceOutlineId: request.input.sourceOutlineId,
      targetOutlineId: request.input.targetOutlineId,
      placement: request.input.placement,
    };
    await saveReview(
      link,
      {
        ...data,
        preview,
        selection: request.input,
        plan,
        approvalId: request.input.pushApprovalId,
      },
      'preview'
    );
    return preview;
  }
  if (request.action === 'apply') {
    const existing = await database
      .selectFrom('notion_page_operations')
      .selectAll()
      .where('preview_id', '=', request.input.previewId)
      .where('link_id', '=', link.id)
      .where('actor_id', '=', link.actor_id)
      .executeTakeFirst();
    if (existing) {
      if (existing.data.version !== link.version)
        throw failure('Operation belongs to an old source approval.', 403);
      return operationSummary(existing);
    }
    const data = await review(link, request.input.previewId, 'preview');
    if (
      !data.preview?.canApply ||
      !data.plan ||
      !data.selection ||
      !request.input.confirm ||
      !request.input.acknowledgeDifferences ||
      (data.preview.requiresExternalRaceAcknowledgement &&
        !request.input.acknowledgeExternalRace)
    )
      throw failure('Confirm the page preview and its limitations first.');
    await fresh(link, account, data);
    const steps = await makeSteps(link, data);
    const operationId = id();
    const intent: PageIntent = {
      deadline: expires().toISOString(),
      account,
      version: link.version,
      reviewId: data.preview.id,
      approvalId: data.approvalId,
      steps,
      completed: 0,
      message: null,
      retryAt: null,
      expectedLocal: data.comparison.local.fingerprint,
      expectedNotion: data.comparison.notion.fingerprint,
    };
    await database.transaction().execute(async (trx) => {
      await authorized(workspaceId, pageId, account, link, true, trx);
      if (
        await trx
          .selectFrom('notion_page_operations')
          .select('id')
          .where('link_id', '=', link.id)
          .where('status', 'in', active)
          .executeTakeFirst()
      )
        throw failure('Another page operation is unresolved.');
      await trx
        .insertInto('notion_page_operations')
        .values({
          id: operationId,
          link_id: link.id,
          actor_id: link.actor_id,
          preview_id: data.preview!.id,
          status: 'ready',
          data: json(intent),
          lease_until: null,
        })
        .execute();
    });
    await executeNotionPageOperation(operationId);
    const row = await database
      .selectFrom('notion_page_operations')
      .selectAll()
      .where('id', '=', operationId)
      .executeTakeFirstOrThrow();
    return operationSummary(row);
  }
  if (request.action === 'operation' || request.action === 'reconcile') {
    let row = await database
      .selectFrom('notion_page_operations')
      .selectAll()
      .where('id', '=', request.input.operationId)
      .where('link_id', '=', link.id)
      .where('actor_id', '=', link.actor_id)
      .executeTakeFirst();
    if (!row || row.data.version !== link.version)
      throw failure('Operation unavailable.', 403);
    if (request.action === 'reconcile')
      await reconcilePageOperation(
        row.id,
        request.input.confirmObserved === true,
        account
      );
    row = await database
      .selectFrom('notion_page_operations')
      .selectAll()
      .where('id', '=', row.id)
      .executeTakeFirstOrThrow();
    return operationSummary(row);
  }
  throw failure('Unknown page operation.');
}

async function validApproval(link: NonNullable<Link>, approvalId?: string) {
  if (!approvalId) return null;
  return database
    .selectFrom('notion_page_approvals')
    .selectAll()
    .where('id', '=', approvalId)
    .where('link_id', '=', link.id)
    .where('actor_id', '=', link.actor_id)
    .where('version', '=', link.version)
    .where('expires_at', '>', new Date())
    .where('secret', 'is not', null)
    .executeTakeFirst();
}
async function makeSteps(
  link: NonNullable<Link>,
  data: PageReview
): Promise<Step[]> {
  const plan = data.plan!,
    input = data.selection!;
  if (input.direction === 'pull') {
    let body = data.body;
    if (input.placement === 'replace')
      for (const change of plan.changes)
        body = replaceLocalSlot(body, change.targetSlotId, change.runs);
    else
      body = insertLocalRegion(
        body,
        link.page_id,
        plan.source,
        plan.target?.id ?? null,
        input.placement,
        () => generateId(IdType.Block)
      ).body;
    return [
      {
        state: 'pending',
        kind: 'update',
        targetId: link.page_id,
        body: {},
        beforeHash: data.comparison.local.fingerprint,
        localBody: body,
        localRevision:
          data.comparison.local.revision === 'empty'
            ? null
            : data.comparison.local.revision,
      },
    ];
  }
  if (input.placement === 'replace')
    return plan.changes.map((change) => {
      const region = findPageRegion(
        data.comparison.notion,
        change.targetSlotId
      );
      if (!region) throw failure('Target region unavailable.');
      return {
        state: 'pending',
        kind: 'update',
        targetId: change.targetSlotId,
        body: { [region.kind]: { rich_text: notionRichText(change.runs) } },
        beforeHash: pageHash(region.runs),
      };
    });
  const targetId = plan.target?.id;
  const find = (
    entries: ProviderBlock[],
    parent: string
  ): { siblings: ProviderBlock[]; parent: string } | null => {
    if (entries.some((e) => e.id === targetId))
      return { siblings: entries, parent };
    for (const e of entries) {
      const found = find(e.children ?? [], e.id);
      if (found) return found;
    }
    return null;
  };
  const scope =
    input.placement === 'end'
      ? { siblings: data.tree, parent: link.source_id }
      : find(data.tree, link.source_id);
  if (!scope) throw failure('Insertion target unavailable.');
  const at =
    scope.siblings.findIndex((e) => e.id === targetId) +
    (input.placement === 'after' ? 1 : 0);
  const position =
    input.placement === 'end'
      ? { type: 'end' }
      : at === 0
        ? { type: 'start' }
        : {
            type: 'after_block',
            after_block: { id: scope.siblings[at - 1]!.id },
          };
  return [
    {
      state: 'pending',
      kind: 'insert',
      targetId: scope.parent,
      body: { children: [regionToNotion(plan.source)], position },
      beforeHash: pageHash(scope.siblings.map((e) => e.id)),
      beforeIds: scope.siblings.map((e) => e.id),
    },
  ];
}

/** Claims/fences encompass every journal write. No transaction spans HTTP. */
export async function executeNotionPageOperation(operationId: string) {
  const claim = await database.transaction().execute(async (trx) => {
    const row = await trx
      .selectFrom('notion_page_operations')
      .selectAll()
      .where('id', '=', operationId)
      .forUpdate()
      .executeTakeFirst();
    if (
      !row ||
      !['ready', 'waiting', 'running'].includes(row.status) ||
      row.next_at.getTime() > Date.now() ||
      (row.lease_until && row.lease_until.getTime() > Date.now())
    )
      return null;
    if (
      row.data.steps.some((s) =>
        ['sending', 'acknowledged', 'uncertain'].includes(s.state)
      )
    ) {
      for (const step of row.data.steps)
        if (['sending', 'acknowledged'].includes(step.state))
          step.state = 'uncertain';
      row.data.message =
        'The worker stopped after sending a request. Inspect the external result; it will not be resent.';
      await trx
        .updateTable('notion_page_operations')
        .set({ status: 'uncertain', data: json(row.data), lease_until: null })
        .where('id', '=', row.id)
        .execute();
      await trx
        .updateTable('notion_page_approvals')
        .set({ secret: null })
        .where('link_id', '=', row.link_id)
        .execute();
      return null;
    }
    const generation = row.generation + 1;
    await trx
      .updateTable('notion_page_operations')
      .set({
        status: 'running',
        generation,
        lease_until: new Date(Date.now() + 120000),
      })
      .where('id', '=', row.id)
      .execute();
    return { ...row, generation };
  });
  if (!claim) return;
  const intent = claim.data;
  const link = await database
    .selectFrom('notion_page_links')
    .selectAll()
    .where('id', '=', claim.link_id)
    .executeTakeFirst();
  if (!link) return;
  const owns = async (trx?: Transaction<DatabaseSchema>) => {
    const db = trx ?? database;
    const row = await db
      .selectFrom('notion_page_operations')
      .select('id')
      .where('id', '=', claim.id)
      .where('generation', '=', claim.generation)
      .where('status', '=', 'running')
      .where('lease_until', '>', new Date())
      .executeTakeFirst();
    if (!row) throw failure('Operation lease changed.');
    await authorized(
      link.workspace_id,
      link.page_id,
      intent.account,
      link,
      !!trx,
      trx
    );
    if (link.version !== intent.version)
      throw failure('Source approval changed.', 403);
    await db
      .updateTable('notion_page_operations')
      .set({ lease_until: new Date(Date.now() + 120000) })
      .where('id', '=', claim.id)
      .where('generation', '=', claim.generation)
      .where('status', '=', 'running')
      .where('lease_until', '>', new Date())
      .execute();
  };
  const save = async (
    status: string,
    message: string | null = null,
    retryAt: number | null = null
  ) => {
    intent.message = message;
    intent.retryAt = retryAt ? new Date(retryAt).toISOString() : null;
    minimizeIntent(
      intent,
      ['completed', 'closed', 'conflict', 'blocked'].includes(status)
    );
    return database
      .updateTable('notion_page_operations')
      .set({
        status,
        data: json(intent),
        lease_until:
          status === 'running' ? new Date(Date.now() + 120000) : null,
        next_at: new Date(retryAt ?? Date.now()),
      })
      .where('id', '=', claim.id)
      .where('generation', '=', claim.generation)
      .where('status', '=', 'running')
      .where('lease_until', '>', new Date())
      .executeTakeFirst();
  };
  try {
    await owns();
    if (Date.parse(intent.deadline) < Date.now())
      throw failure('Operation expired. Compare again.');
    const current = await snapshot(
      link.workspace_id,
      link.page_id,
      intent.account,
      link
    );
    if (
      current.comparison.local.fingerprint !== intent.expectedLocal ||
      current.comparison.notion.fingerprint !== intent.expectedNotion
    )
      throw failure('Pages changed before the next operation.');
    for (const step of intent.steps) {
      if (step.state === 'completed') continue;
      await owns();
      if (step.localBody) {
        await database.transaction().execute(async (trx) => {
          await owns(trx);
          const a = await authorized(
            link.workspace_id,
            link.page_id,
            intent.account,
            link,
            true,
            trx
          );
          const locked = lockedPage(a.node);
          if (locked) throw failure(locked);
          const body = await readRepairBody(a.ctx, link.page_id);
          if (
            pageHash(body.content) !== intent.expectedLocal ||
            body.revision !== step.localRevision
          )
            throw failure('Local page changed.');
          const ydoc = await repairDocumentState(a.ctx, link.page_id, body);
          {
            const content = richTextContentSchema.parse(step.localBody),
              delta = ydoc.update(richTextContentSchema, content);
            if (delta)
              await persistDocumentUpdate(
                trx,
                {
                  documentId: link.page_id,
                  workspaceId: link.workspace_id,
                  userId: link.actor_id,
                  rootId: a.row.root_id,
                  expectedRevision: body.revision,
                },
                delta,
                content
              );
            step.state = 'completed';
            intent.completed++;
            intent.expectedLocal = pageHash(content);
            await trx
              .updateTable('notion_page_operations')
              .set({ data: json(intent) })
              .where('id', '=', claim.id)
              .where('generation', '=', claim.generation)
              .where('status', '=', 'running')
              .execute();
          }
        });
        eventBus.publish({
          type: 'document.updated',
          documentId: link.page_id,
          workspaceId: link.workspace_id,
        });
        const node = await database
          .selectFrom('nodes')
          .select('root_id')
          .where('id', '=', link.page_id)
          .where('workspace_id', '=', link.workspace_id)
          .executeTakeFirst();
        if (node)
          eventBus.publish({
            type: 'document.update.created',
            documentId: link.page_id,
            rootId: node.root_id,
            workspaceId: link.workspace_id,
          });
      } else {
        const approval = await validApproval(link, intent.approvalId);
        if (!approval?.secret) throw failure('Write approval expired.');
        const token = decryptNotionToken(
          approval.secret,
          config.notionMigration.encryptionKey ?? '',
          link.workspace_id
        );
        await database.transaction().execute(async (trx) => {
          await owns(trx);
          await trx
            .insertInto('notion_page_source_leases')
            .values({
              source_id: link.source_id,
              operation_id: claim.id,
              generation: claim.generation,
              expires_at: new Date(Date.now() + 90000),
            })
            .onConflict((c) => c.column('source_id').doNothing())
            .execute();
          const lease = await trx
            .selectFrom('notion_page_source_leases')
            .selectAll()
            .where('source_id', '=', link.source_id)
            .forUpdate()
            .executeTakeFirst();
          if (
            lease &&
            lease.operation_id !== claim.id &&
            lease.expires_at.getTime() > Date.now()
          )
            throw failure('Another operation is updating this source page.');
          await trx
            .insertInto('notion_page_source_leases')
            .values({
              source_id: link.source_id,
              operation_id: claim.id,
              generation: claim.generation,
              expires_at: new Date(Date.now() + 90000),
            })
            .onConflict((c) =>
              c.column('source_id').doUpdateSet({
                operation_id: claim.id,
                generation: claim.generation,
                expires_at: new Date(Date.now() + 90000),
              })
            )
            .execute();
        });
        const guard = async () => {
          await owns();
          if (!(await validApproval(link, intent.approvalId)))
            throw failure('Write approval expired.');
          const lease = await database
            .updateTable('notion_page_source_leases')
            .set({ expires_at: new Date(Date.now() + 90000) })
            .where('source_id', '=', link.source_id)
            .where('operation_id', '=', claim.id)
            .where('generation', '=', claim.generation)
            .where('expires_at', '>', new Date())
            .returning('source_id')
            .executeTakeFirst();
          if (!lease) throw failure('Source operation lease changed.');
        };
        const reader = controlledNotionApi(token, approval.identity, guard);
        const before = await sourcePage(reader, link.source_id);
        if (before.side.fingerprint !== intent.expectedNotion)
          throw failure('Source page changed after preview.');
        if (step.kind === 'update') {
          const currentTarget = before.side.slots.find(
            (slot) => slot.id === step.targetId
          );
          if (
            !currentTarget?.supported ||
            !Object.hasOwn(step.body, currentTarget.kind) ||
            pageHash(currentTarget.runs) !== step.beforeHash
          )
            throw failure(
              'The selected Notion block changed. Compare again before replacing it.'
            );
        }
        await guard();
        step.state = 'sending';
        await save('running');
        const response = await controlledNotionPageWriter(
          token,
          approval.identity,
          guard
        ).write(
          '/blocks/' +
            step.targetId +
            (step.kind === 'insert' ? '/children' : ''),
          step.body
        );
        if (step.kind === 'insert') {
          if (
            !Array.isArray(response.results) ||
            response.results.length !== 1 ||
            !uuid(response.results[0]?.id)
          )
            throw new NotionWriteError(200, true);
          step.resultIds = response.results.map((r: { id: string }) => r.id);
        }
        step.state = 'acknowledged';
        await save('running');
        const after = await sourcePage(reader, link.source_id);
        if (!observedStep(step, after)) throw new NotionWriteError(200, true);
        step.state = 'completed';
        intent.completed++;
        intent.expectedNotion = after.side.fingerprint;
        await save('running');
      }
    }
    await owns();
    await save('completed');
    await eraseApprovals(link.id);
  } catch (error) {
    const sending = intent.steps.find((s) => s.state === 'sending');
    const acknowledged = intent.steps.find((s) => s.state === 'acknowledged');
    if (error instanceof NotionRateError) {
      if (acknowledged) {
        acknowledged.state = 'uncertain';
        await save(
          'uncertain',
          'The write was acknowledged, but its readback is unavailable. Inspect it without resending.'
        );
        await eraseApprovals(link.id);
        return;
      }
      if (sending) sending.state = 'pending';
      await save(
        error.blocked ? 'blocked' : 'waiting',
        error.blocked
          ? 'Notion restricted this connection. Explicit revalidation is required.'
          : 'Waiting for the shared Notion request budget.',
        error.blocked ? null : Math.max(Date.now() + 1000, error.retryAt)
      );
      if (error.blocked) await eraseApprovals(link.id);
    } else {
      if (sending) sending.state = 'uncertain';
      if (acknowledged) acknowledged.state = 'uncertain';
      const uncertain =
        !!acknowledged ||
        (!!sending &&
          (!(error instanceof NotionWriteError) || error.uncertain));
      await save(
        uncertain
          ? 'uncertain'
          : intent.completed
            ? 'partially-applied'
            : 'conflict',
        uncertain
          ? 'The external result is unknown. Inspect it before taking another action.'
          : 'The operation stopped; compare the pages again.'
      );
      await eraseApprovals(link.id);
    }
  } finally {
    await database
      .deleteFrom('notion_page_source_leases')
      .where('operation_id', '=', claim.id)
      .where('generation', '=', claim.generation)
      .execute();
  }
}

function observedStep(
  step: Step,
  source: Awaited<ReturnType<typeof sourcePage>>
) {
  const find = (
    entries: ProviderBlock[],
    id: string
  ): ProviderBlock | undefined => {
    for (const e of entries) {
      if (e.id === id) return e;
      const b = find(e.children ?? [], id);
      if (b) return b;
    }
    return undefined;
  };
  if (step.kind === 'update') {
    const block = find(source.tree, step.targetId);
    if (!block) return false;
    const desired = step.body[block.type] as
      | { rich_text?: unknown[] }
      | undefined;
    return (
      !!desired &&
      pageHash(
        normalizeRuns(block[block.type]?.rich_text ?? [], 'notion').runs
      ) === pageHash(normalizeRuns(desired.rich_text ?? [], 'notion').runs)
    );
  }
  // With an acknowledged response, only those exact returned IDs count. A lost
  // append ACK remains uncertain: no heuristic adoption or blind resubmission.
  const ids = step.resultIds;
  if (!ids?.length || ids.some((id) => step.beforeIds?.includes(id)))
    return false;
  const siblings =
    uuid(step.targetId) === source.side.id
      ? source.tree
      : find(source.tree, step.targetId)?.children;
  const wanted = step.body.children as ProviderBlock[];
  if (!siblings || ids.length !== wanted.length) return false;
  const same = (
    actual: ProviderBlock | undefined,
    expected: ProviderBlock
  ): boolean => {
    if (!actual || actual.type !== expected.type) return false;
    const a = actual[actual.type] ?? {},
      b = expected[expected.type] ?? {};
    if (
      pageHash(normalizeRuns(a.rich_text ?? [], 'notion').runs) !==
      pageHash(normalizeRuns(b.rich_text ?? [], 'notion').runs)
    )
      return false;
    if (
      expected.type === 'callout' &&
      ((a.color ?? 'default') !== (b.color ?? 'default') ||
        (a.icon?.emoji ?? null) !== (b.icon?.emoji ?? null))
    )
      return false;
    if (expected.type === 'to_do' && !!a.checked !== !!b.checked) return false;
    const children = actual.children ?? [],
      desired = b.children ?? [];
    return (
      children.length === desired.length &&
      children.every((child, i) => same(child, desired[i]))
    );
  };
  const position = step.body.position as {
    type: string;
    after_block?: { id: string };
  };
  const at =
    position.type === 'start'
      ? 0
      : position.type === 'end'
        ? siblings.length - ids.length
        : siblings.findIndex((b) => b.id === position.after_block?.id) + 1;
  return (
    at >= 0 &&
    ids.every(
      (id, i) =>
        siblings[at + i]?.id === id && same(siblings[at + i], wanted[i]!)
    )
  );
}
export async function reconcilePageOperation(
  operationId: string,
  confirmObserved = false,
  currentAccount?: AccountContext
) {
  const row = await database
    .selectFrom('notion_page_operations')
    .selectAll()
    .where('id', '=', operationId)
    .executeTakeFirst();
  if (!row || !['uncertain', 'partially-applied'].includes(row.status)) return;
  const link = await database
    .selectFrom('notion_page_links')
    .selectAll()
    .where('id', '=', row.link_id)
    .executeTakeFirst();
  if (!link) return;
  if (link.version !== row.data.version || link.actor_id !== row.actor_id)
    throw failure('Operation source approval changed.', 403);
  const actor = currentAccount ?? row.data.account;
  await authorized(link.workspace_id, link.page_id, actor, link);
  const api = await sourceApi(
    link.connection_id,
    link.workspace_id,
    async () => {
      await authorized(link.workspace_id, link.page_id, actor, link);
    }
  );
  const source = await sourcePage(api, link.source_id);
  for (const step of row.data.steps)
    if (
      step.state === 'uncertain' &&
      !step.localBody &&
      observedStep(step, source)
    ) {
      step.state = 'completed';
      row.data.completed++;
    }
  const complete = row.data.steps.every((s) => s.state === 'completed');
  minimizeIntent(row.data, complete || confirmObserved);
  if (confirmObserved && !complete)
    row.data.message =
      'Closed after explicit review of the current pages. Unconfirmed steps remain unconfirmed and will never be resent. Compare again before a new operation.';
  await database
    .updateTable('notion_page_operations')
    .set({
      status: complete ? 'completed' : confirmObserved ? 'closed' : row.status,
      data: json(row.data),
      generation: row.generation + 1,
      lease_until: null,
    })
    .where('id', '=', row.id)
    .where('generation', '=', row.generation)
    .where('status', '=', row.status)
    .execute();
  await eraseApprovals(link.id);
}
/** Ends the transfers these members started and forgets their credentials. */
export async function stopMemberPageOperations(
  trx: Transaction<DatabaseSchema>,
  userIds: string[]
) {
  const rows = await trx
    .selectFrom('notion_page_operations')
    .selectAll()
    .where('actor_id', 'in', userIds)
    .where('status', 'in', ['ready', 'waiting', 'running'])
    .orderBy('id')
    .forUpdate()
    .execute();
  for (const row of rows) {
    const sent = row.data.steps.filter((step) =>
      ['sending', 'acknowledged', 'uncertain'].includes(step.state)
    );
    for (const step of sent) step.state = 'uncertain';
    const status = sent.length ? 'uncertain' : 'blocked';
    row.data.message = sent.length
      ? 'The account that started this was suspended after a request was sent. Inspect the external result; it will not be resent.'
      : 'Stopped: the account that started this was suspended.';
    minimizeIntent(row.data, status === 'blocked');
    await trx
      .updateTable('notion_page_operations')
      .set({
        status,
        data: json(row.data),
        generation: row.generation + 1,
        lease_until: null,
      })
      .where('id', '=', row.id)
      .execute();
  }
  await trx
    .updateTable('notion_page_approvals')
    .set({ secret: null })
    .where('actor_id', 'in', userIds)
    .where('secret', 'is not', null)
    .execute();
}
export async function cleanExpiredPageCredentials() {
  await database
    .deleteFrom('notion_page_reviews')
    .where('expires_at', '<=', new Date())
    .execute();
  await database
    .updateTable('notion_page_approvals')
    .set({ secret: null })
    .where('expires_at', '<=', new Date())
    .where('secret', 'is not', null)
    .execute();
  const rows = await database
    .selectFrom('notion_page_approvals')
    .selectAll()
    .where('secret', 'is not', null)
    .execute();
  for (const row of rows) {
    const link = await database
      .selectFrom('notion_page_links')
      .selectAll()
      .where('id', '=', row.link_id)
      .executeTakeFirst();
    try {
      if (!link || link.version !== row.version)
        throw failure('Approval changed.');
      await authorized(link.workspace_id, link.page_id, row.account, link);
    } catch {
      await database
        .updateTable('notion_page_approvals')
        .set({ secret: null })
        .where('id', '=', row.id)
        .execute();
    }
  }
}
export async function scanPageOperations() {
  await cleanExpiredPageCredentials();
  const rows = await database
    .selectFrom('notion_page_operations')
    .select('id')
    .where('status', 'in', ['ready', 'waiting', 'running'])
    .where('next_at', '<=', new Date())
    .where((eb) =>
      eb.or([
        eb('lease_until', 'is', null),
        eb('lease_until', '<=', new Date()),
      ])
    )
    .orderBy('next_at')
    .limit(20)
    .execute();
  for (const row of rows) await executeNotionPageOperation(row.id);
}
