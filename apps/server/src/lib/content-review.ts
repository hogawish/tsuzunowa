import { randomUUID } from 'node:crypto';

import type { Transaction } from 'kysely';

import {
  type ContentReviewAction,
  type ContentReviewItem,
  type ContentReviewResponse,
  type DocumentContent,
  type NodeAttributes,
  canSeeEmailAddresses,
  extractNodeRole,
  generateId,
  getNodeModel,
  hasNodeRole,
  hideEmailAddresses,
  IdType,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { canReadChatNode } from '@colanode/server/lib/chat-policy';
import { eventBus } from '@colanode/server/lib/event-bus';
import { fetchNodeTree, mapNode } from '@colanode/server/lib/nodes';
import type { WorkspaceContext } from '@colanode/server/types/api';

export interface ReviewSnapshot {
  attributes: Extract<NodeAttributes, { type: 'page' | 'record' }>;
  content: DocumentContent;
  databaseAttributes?: Extract<NodeAttributes, { type: 'database' }>;
}

export class ReviewError extends Error {
  constructor(
    message: string,
    public status = 400
  ) {
    super(message);
  }
}

const editorAccess = async (workspace: WorkspaceContext, nodeId: string) => {
  if (!(await canReadChatNode(workspace.id, nodeId))) {
    throw new ReviewError('Draft is unavailable or you cannot edit it.', 404);
  }
  const tree = await fetchNodeTree(nodeId);
  const row = tree.at(-1);
  const role =
    row?.workspace_id === workspace.id
      ? extractNodeRole(
          tree.map(mapNode),
          workspace.user.id,
          workspace.user.groupRoles
        )
      : null;
  if (!row || !role || !hasNodeRole(role, 'editor'))
    throw new ReviewError('Draft is unavailable or you cannot edit it.', 404);
  if (
    (row.type !== 'page' && row.type !== 'record') ||
    'publicationId' in row.attributes
  )
    throw new ReviewError('Choose an editable draft page or record.');
  return { row, role };
};

/** The publication Space, or null when this person cannot open it. */
const findTarget = async (workspace: WorkspaceContext, spaceId: string) => {
  const tree = await fetchNodeTree(spaceId);
  const row = tree.at(-1);
  const role =
    row?.workspace_id === workspace.id && row.type === 'space'
      ? extractNodeRole(
          tree.map(mapNode),
          workspace.user.id,
          workspace.user.groupRoles
        )
      : null;
  return row && role && hasNodeRole(role, 'viewer') ? { row, role } : null;
};

const targetUnavailable = () =>
  new ReviewError(
    'Publication Space is unavailable or you cannot publish there.',
    403
  );

const targetAccess = async (
  workspace: WorkspaceContext,
  spaceId: string,
  publish = false
) => {
  const target = await findTarget(workspace, spaceId);
  if (!target || (publish && !hasNodeRole(target.role, 'editor')))
    throw targetUnavailable();
};

// The first version publishes self-contained text and scalar/select fields.
// Referenced pages, files and databases must never silently retain private IDs.
export const validateReviewSnapshot = (snapshot: ReviewSnapshot) => {
  const supportedBlocks = new Set([
    'paragraph',
    'heading1',
    'heading2',
    'heading3',
    'bulletList',
    'orderedList',
    'listItem',
    'blockquote',
    'codeBlock',
    'horizontalRule',
    'hardBreak',
    'taskList',
    'taskItem',
    'toggle',
    'columnList',
    'column',
    'toggleHeader',
    'toggleContent',
    'table',
    'tableRow',
    'tableCell',
    'tableHeader',
  ]);
  if (snapshot.content.type !== 'rich_text')
    throw new ReviewError(
      'This content type is not supported by review publishing yet.'
    );
  for (const block of Object.values(snapshot.content.blocks)) {
    if (
      !supportedBlocks.has(block.type) ||
      block.content?.some((leaf) => !['text', 'hardBreak'].includes(leaf.type))
    )
      throw new ReviewError(
        'This trial publishes text content only. Embedded pages, databases, files and mentions are not supported yet.'
      );
  }
  if (snapshot.databaseAttributes) {
    const fields = Object.values(snapshot.databaseAttributes.fields);
    if (
      fields.some(
        (f) =>
          ![
            'text',
            'number',
            'date',
            'boolean',
            'email',
            'phone',
            'url',
            'select',
            'multi_select',
          ].includes(f.type)
      )
    )
      throw new ReviewError(
        'This trial publishes only text, number, date, boolean, email, phone, URL and select fields.'
      );
    if (
      snapshot.attributes.type === 'record' &&
      Object.keys(snapshot.attributes.fields).some(
        (id) => !snapshot.databaseAttributes!.fields[id]
      )
    )
      throw new ReviewError('A record field has no approved field definition.');
  }
};

const previewText = (snapshot: ReviewSnapshot) => {
  if (snapshot.content.type !== 'rich_text') return '';
  const fields =
    snapshot.attributes.type === 'record'
      ? Object.entries(snapshot.attributes.fields)
          .map(([id, value]) => {
            const field = snapshot.databaseAttributes?.fields[id];
            const label = (v: unknown) =>
              field && 'options' in field && typeof v === 'string'
                ? (field.options?.[v]?.name ?? v)
                : String(v ?? '');
            return (
              (field?.name ?? id) +
              ': ' +
              (Array.isArray(value.value)
                ? value.value.map(label).join(', ')
                : label(value.value))
            );
          })
          .join('\n')
      : '';
  return (
    fields +
    '\n' +
    Object.values(snapshot.content.blocks)
      .map((b) => (b.content ?? []).map((l) => l.text ?? '').join(''))
      .filter(Boolean)
      .join('\n')
  );
};

export const listContentReviews = async (
  workspace: WorkspaceContext,
  nodeId: string
): Promise<ContentReviewResponse> => {
  const { role } = await editorAccess(workspace, nodeId);
  const rows = await database
    .selectFrom('content_reviews')
    .selectAll()
    .where('workspace_id', '=', workspace.id)
    .where('node_id', '=', nodeId)
    .where('source_deleted_at', 'is', null)
    .orderBy('version', 'desc')
    .execute();
  const reviews: ContentReviewItem[] = [];
  for (const row of rows) {
    // Without access to the destination, a version is still listed, but
    // nothing about where it goes or went is sent.
    const target = row.target_deleted_at
      ? null
      : await findTarget(workspace, row.target_space_id);
    const actors = await database
      .selectFrom('users')
      .select(['id', 'name'])
      .where('workspace_id', '=', workspace.id)
      .where('id', 'in', [
        row.submitted_by,
        ...(row.decided_by ? [row.decided_by] : []),
      ])
      .execute();
    const names = new Map(
      actors.map((a) => [
        a.id,
        canSeeEmailAddresses(workspace.user.role) || a.id === workspace.user.id
          ? a.name
          : hideEmailAddresses(a.name),
      ])
    );
    reviews.push({
      id: row.id,
      version: row.version,
      status: row.status,
      name: row.snapshot.attributes.name,
      preview: previewText(row.snapshot),
      targetSpaceId: target?.row.id ?? null,
      targetSpaceName:
        target?.row.attributes.type === 'space'
          ? target.row.attributes.name
          : null,
      canPublish: !!target && hasNodeRole(target.role, 'editor'),
      submittedBy: names.get(row.submitted_by) ?? row.submitted_by,
      submittedAt: row.submitted_at.toISOString(),
      decidedBy: row.decided_by
        ? (names.get(row.decided_by) ?? row.decided_by)
        : null,
      decidedAt: row.decided_at?.toISOString() ?? null,
      comment: row.comment,
      publishedNodeId: target ? row.published_node_id : null,
    });
  }
  return { reviews, canApprove: hasNodeRole(role, 'admin') };
};

export const changeContentReview = async (
  workspace: WorkspaceContext,
  nodeId: string,
  action: ContentReviewAction
) => {
  const { row: source, role } = await editorAccess(workspace, nodeId);
  const created: { id: string; rootId: string }[] = [];
  await database
    .transaction()
    .setIsolationLevel('repeatable read')
    .execute(async (trx) => {
      if (action.action === 'submit') {
        await targetAccess(workspace, action.targetSpaceId);
        if (source.root_id === action.targetSpaceId)
          throw new ReviewError(
            'Choose a separate publication Space so readers do not need draft access.'
          );
        const fresh = await trx
          .selectFrom('nodes')
          .selectAll()
          .where('id', '=', nodeId)
          .forUpdate()
          .executeTakeFirstOrThrow();
        const doc = await trx
          .selectFrom('documents')
          .select('content')
          .where('id', '=', nodeId)
          .executeTakeFirst();
        const snapshot: ReviewSnapshot = {
          attributes: fresh.attributes as ReviewSnapshot['attributes'],
          content: (doc?.content ?? {
            type: 'rich_text',
            blocks: {},
          }) as DocumentContent,
        };
        if (fresh.attributes.type === 'record') {
          const db = await trx
            .selectFrom('nodes')
            .select('attributes')
            .where('id', '=', fresh.attributes.databaseId)
            .where('workspace_id', '=', workspace.id)
            .executeTakeFirst();
          if (db?.attributes.type !== 'database')
            throw new ReviewError('Source database is unavailable.');
          snapshot.databaseAttributes = db.attributes;
        }
        validateReviewSnapshot(snapshot);
        // Keep the destination from being deleted before this is saved. Its
        // deletion marks the versions that were sent to it.
        const target = await trx
          .selectFrom('nodes')
          .select('id')
          .where('id', '=', action.targetSpaceId)
          .forKeyShare()
          .executeTakeFirst();
        if (!target) throw targetUnavailable();
        const last = await trx
          .selectFrom('content_reviews')
          .select('version')
          .where('node_id', '=', nodeId)
          .orderBy('version', 'desc')
          .executeTakeFirst();
        await trx
          .insertInto('content_reviews')
          .values({
            id: randomUUID(),
            workspace_id: workspace.id,
            node_id: nodeId,
            target_space_id: action.targetSpaceId,
            version: (last?.version ?? 0) + 1,
            status: 'in_review',
            snapshot: JSON.stringify(snapshot),
            submitted_by: workspace.user.id,
            submitted_at: new Date(),
            comment: '',
          })
          .execute();
        return;
      }
      const review = await trx
        .selectFrom('content_reviews')
        .selectAll()
        .where('id', '=', action.reviewId)
        .where('node_id', '=', nodeId)
        .where('workspace_id', '=', workspace.id)
        .where('source_deleted_at', 'is', null)
        .forUpdate()
        .executeTakeFirst();
      if (!review) throw new ReviewError('Review version not found.', 404);
      if (action.action !== 'publish') {
        if (!hasNodeRole(role, 'admin'))
          throw new ReviewError(
            'A draft Space admin must review this version.',
            403
          );
        if (review.status !== 'in_review')
          throw new ReviewError(
            'This version has already been decided. Submit a new version.',
            409
          );
        await trx
          .updateTable('content_reviews')
          .set({
            status:
              action.action === 'approve' ? 'approved' : 'changes_requested',
            decided_by: workspace.user.id,
            decided_at: new Date(),
            comment: action.comment?.trim() ?? '',
          })
          .where('id', '=', review.id)
          .execute();
        return;
      }
      if (review.target_deleted_at) throw targetUnavailable();
      await targetAccess(workspace, review.target_space_id, true);
      if (review.status === 'published') return; // Retrying a publish never creates a duplicate.
      if (review.status !== 'approved')
        throw new ReviewError(
          'Only an approved version can be published.',
          409
        );
      const snapshot = review.snapshot;
      validateReviewSnapshot(snapshot);
      const pubId = generateId(
        snapshot.attributes.type === 'page' ? IdType.Page : IdType.Record
      );
      let parentId = review.target_space_id;
      if (snapshot.attributes.type === 'record') {
        const databaseId = generateId(IdType.Database);
        // A version-specific database preserves the approved field definitions.
        const attributes = {
          ...snapshot.databaseAttributes!,
          parentId,
          name: `${snapshot.databaseAttributes!.name} · v${review.version}`,
          publicationId: review.id,
        };
        await insertPublishedNode(
          trx,
          workspace,
          databaseId,
          review.target_space_id,
          attributes
        );
        const viewId = generateId(IdType.DatabaseView);
        await insertPublishedNode(
          trx,
          workspace,
          viewId,
          review.target_space_id,
          {
            type: 'database_view',
            parentId: databaseId,
            name: 'Published',
            layout: 'table',
            index: 'a0',
          }
        );
        parentId = databaseId;
        created.push(
          { id: databaseId, rootId: review.target_space_id },
          { id: viewId, rootId: review.target_space_id }
        );
      }
      const attributes = {
        ...snapshot.attributes,
        parentId,
        name: `${snapshot.attributes.name} · v${review.version}`,
        publicationId: review.id,
        ...(snapshot.attributes.type === 'record'
          ? { databaseId: parentId }
          : {}),
      };
      await insertPublishedNode(
        trx,
        workspace,
        pubId,
        review.target_space_id,
        attributes
      );
      const content = JSON.parse(
        JSON.stringify(snapshot.content)
      ) as DocumentContent;
      if (content.type === 'rich_text')
        for (const b of Object.values(content.blocks))
          if (b.parentId === nodeId) b.parentId = pubId;
      const ydoc = new YDoc();
      const update = ydoc.update(
        getNodeModel(attributes.type).documentSchema!,
        content
      )!;
      const docUpdate = await trx
        .insertInto('document_updates')
        .values({
          id: generateId(IdType.Update),
          document_id: pubId,
          workspace_id: workspace.id,
          root_id: review.target_space_id,
          data: update,
          created_by: workspace.user.id,
          created_at: new Date(),
        })
        .returning('revision')
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('documents')
        .values({
          id: pubId,
          workspace_id: workspace.id,
          content: JSON.stringify(content),
          revision: docUpdate.revision,
          created_by: workspace.user.id,
          created_at: new Date(),
        })
        .execute();
      await trx
        .updateTable('content_reviews')
        .set({ status: 'published', published_node_id: pubId })
        .where('id', '=', review.id)
        .execute();
      created.push({ id: pubId, rootId: review.target_space_id });
    });
  for (const node of created)
    eventBus.publish({
      type: 'node.created',
      nodeId: node.id,
      rootId: node.rootId,
      workspaceId: workspace.id,
    });
  const published = created.at(-1);
  if (published) {
    eventBus.publish({
      type: 'document.updated',
      documentId: published.id,
      workspaceId: workspace.id,
    });
    eventBus.publish({
      type: 'document.update.created',
      documentId: published.id,
      rootId: published.rootId,
      workspaceId: workspace.id,
    });
  }
  return listContentReviews(workspace, nodeId);
};

async function insertPublishedNode(
  trx: Transaction<DatabaseSchema>,
  workspace: WorkspaceContext,
  id: string,
  rootId: string,
  attributes: NodeAttributes
) {
  const doc = new YDoc();
  const data = doc.update(
    getNodeModel(attributes.type).attributesSchema,
    attributes
  )!;
  const update = await trx
    .insertInto('node_updates')
    .values({
      id: generateId(IdType.Update),
      node_id: id,
      root_id: rootId,
      workspace_id: workspace.id,
      data,
      created_at: new Date(),
      created_by: workspace.user.id,
    })
    .returning('revision')
    .executeTakeFirstOrThrow();
  await trx
    .insertInto('nodes')
    .values({
      id,
      root_id: rootId,
      workspace_id: workspace.id,
      attributes: JSON.stringify(attributes),
      revision: update.revision,
      created_at: new Date(),
      created_by: workspace.user.id,
    })
    .execute();
}
