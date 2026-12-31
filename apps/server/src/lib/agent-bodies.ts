import type { Transaction } from 'kysely';

import {
  AgentInputError,
  type AgentBlock,
  type AgentBodyEdit,
  type AgentDatabaseReference,
  type Block,
  editAgentBody,
  FileStatus,
  generateId,
  getNodeModel,
  IdType,
  listAgentDatabaseReferences,
  type RichTextContent,
  richTextContentSchema,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import type { DatabaseSchema, SelectNode } from '@colanode/server/data/schema';
import {
  type AgentScopes,
  authorizedAgentTree,
  recordAgentEvent,
  refuseLockedPage,
} from '@colanode/server/lib/agent-keys';
import { visibleBlocks } from '@colanode/server/lib/body-reads';
import { persistDocumentUpdate } from '@colanode/server/lib/documents';
import { mapNode } from '@colanode/server/lib/nodes';
import type { WorkspaceContext } from '@colanode/server/types/api';

type Tx = Transaction<DatabaseSchema>;

// Clients cannot open a body over 8 MiB, history included.
const maxBodyBytes = 4 * 1024 * 1024;
const maxDatabaseLookups = 100;

const text = (value: unknown) =>
  typeof value === 'string' && value ? value : undefined;

/**
 * The blocks of a body that a key may know about. Text is always included. Of
 * the blocks that refer to another node, only completed files of this document
 * and databases that the key can read itself are.
 */
export const readableAgentBlocks = async (
  tx: Tx,
  workspace: WorkspaceContext,
  scopes: AgentScopes,
  leaf: SelectNode,
  content: RichTextContent
): Promise<Block[]> => {
  const blocks = visibleBlocks(leaf.id, content);
  const references = Object.values(content.blocks);

  // Return only direct attachment references whose actual file node
  // and completed version belong to this already authorized document.
  // Arbitrary reference blocks and their children remain filtered.
  if (
    references.some(
      (block) => block.type === 'file' && block.parentId === leaf.id
    )
  ) {
    const files = await tx
      .selectFrom('nodes as file')
      .innerJoin('uploads as upload', (join) =>
        join
          .onRef('upload.file_id', '=', 'file.id')
          .onRef('upload.workspace_id', '=', 'file.workspace_id')
      )
      .select(['file.id', 'file.attributes', 'upload.version_id'])
      .where('file.workspace_id', '=', workspace.id)
      .where('file.parent_id', '=', leaf.id)
      .where('file.root_id', '=', leaf.root_id)
      .where('file.type', '=', 'file')
      .where('upload.uploaded_at', 'is not', null)
      .forShare(['file', 'upload'])
      .execute();
    for (const file of files) {
      const block = content.blocks[file.id];
      if (
        block?.id === file.id &&
        block.type === 'file' &&
        block.parentId === leaf.id &&
        file.attributes.type === 'file' &&
        file.attributes.parentId === leaf.id &&
        file.attributes.status === FileStatus.Ready &&
        file.attributes.version === file.version_id
      ) {
        blocks.push({
          id: file.id,
          type: 'file',
          parentId: leaf.id,
          index: block.index,
        });
      }
    }
  }

  const parents = new Set([leaf.id, ...blocks.map((block) => block.id)]);
  const readable = new Map<string, boolean>();
  for (const [key, block] of Object.entries(content.blocks)) {
    if (
      block.type !== 'database' ||
      block.id !== key ||
      !parents.has(block.parentId)
    )
      continue;
    const databaseId = text(block.attrs?.sourceDatabaseId) ?? block.id;
    if (!readable.has(databaseId)) {
      if (readable.size >= maxDatabaseLookups) continue;
      const tree = await authorizedAgentTree(tx, workspace, scopes, databaseId);
      readable.set(databaseId, tree?.at(-1)?.type === 'database');
    }
    if (!readable.get(databaseId)) continue;
    blocks.push({
      id: block.id,
      type: 'database',
      parentId: block.parentId,
      index: block.index,
      attrs: {
        databaseId,
        ...(text(block.attrs?.sourceViewId) && {
          viewId: block.attrs!.sourceViewId,
        }),
      },
    });
  }
  return blocks;
};

/** How many blocks a page shows that `readable` leaves out. */
export const countOmittedBlocks = (
  documentId: string,
  content: RichTextContent,
  readable: readonly Block[]
) => {
  const known = new Set(readable.map((block) => block.id));
  const childrenOf = new Map<string, Block[]>();
  for (const block of Object.values(content.blocks))
    childrenOf.set(block.parentId, [
      ...(childrenOf.get(block.parentId) ?? []),
      block,
    ]);
  const reached = new Set<string>([documentId]);
  let omitted = 0;
  for (const id of reached)
    for (const child of childrenOf.get(id) ?? []) {
      if (reached.has(child.id)) continue;
      reached.add(child.id);
      if (!known.has(child.id)) omitted++;
    }
  return omitted;
};

/** Answers how each database is shown, once the key may read all of them. */
const authorizeDatabases = async (
  tx: Tx,
  workspace: WorkspaceContext,
  scopes: AgentScopes,
  documentId: string,
  references: readonly AgentDatabaseReference[]
) => {
  if (references.length > maxDatabaseLookups)
    throw new AgentInputError(
      references[maxDatabaseLookups]!.path,
      `One request can show ${maxDatabaseLookups} databases`
    );
  const owned = new Map<string, boolean>();
  for (const { path, databaseId, viewId } of references) {
    if (!owned.has(databaseId)) {
      const tree = await authorizedAgentTree(tx, workspace, scopes, databaseId);
      const database = tree?.at(-1);
      if (database?.type !== 'database')
        throw new AgentInputError(
          `${path}.databaseId`,
          'This is not a database that the key can read'
        );
      owned.set(databaseId, database.parent_id === documentId);
    }
    if (!viewId) continue;
    const view = await tx
      .selectFrom('nodes')
      .select('id')
      .where('id', '=', viewId)
      .where('workspace_id', '=', workspace.id)
      .where('parent_id', '=', databaseId)
      .where('type', '=', 'database_view')
      .executeTakeFirst();
    if (!view)
      throw new AgentInputError(
        `${path}.viewId`,
        'This is not a view of the database'
      );
  }
  return ({ databaseId, viewId }: AgentDatabaseReference) =>
    // As in the app, a page shows its own database under the ID of that
    // database, and any other one, or a chosen view, through a link to it.
    owned.get(databaseId) && !viewId
      ? { id: databaseId, attrs: { inline: true } }
      : {
          id: generateId(IdType.Block),
          attrs: {
            inline: true,
            sourceDatabaseId: databaseId,
            ...(viewId && { sourceViewId: viewId }),
          },
        };
};

export const writeAgentBody = async (
  tx: Tx,
  workspace: WorkspaceContext,
  scopes: AgentScopes,
  keyId: string,
  input: {
    documentId: string;
    expectedRevision: string | null;
    blocks: readonly AgentBlock[];
    edit: AgentBodyEdit;
    action: string;
  }
) => {
  const tree = await authorizedAgentTree(
    tx,
    workspace,
    scopes,
    input.documentId,
    true
  );
  const leaf = tree?.at(-1);
  if (!tree || !leaf || (leaf.type !== 'page' && leaf.type !== 'record'))
    return null;
  refuseLockedPage(leaf);
  if (
    !getNodeModel(leaf.type).canUpdateDocument({
      user: { ...workspace.user, workspaceId: workspace.id },
      node: mapNode(leaf),
      tree: tree.map(mapNode),
    })
  )
    return null;

  const document = await tx
    .selectFrom('documents')
    .select('revision')
    .where('workspace_id', '=', workspace.id)
    .where('id', '=', leaf.id)
    .forUpdate()
    .executeTakeFirst();
  if ((document?.revision ?? null) !== input.expectedRevision)
    return 'conflict' as const;

  const updates = await tx
    .selectFrom('document_updates')
    .select('data')
    .where('workspace_id', '=', workspace.id)
    .where('document_id', '=', leaf.id)
    .orderBy('revision')
    .execute();
  const ydoc = new YDoc(
    updates.map((row) => row.data),
    leaf.id
  );
  const parsed = document
    ? richTextContentSchema.safeParse(ydoc.getObject())
    : null;
  if (parsed && !parsed.success) return null;
  const current: RichTextContent = parsed?.data ?? {
    type: 'rich_text',
    blocks: {},
  };

  const readable = await readableAgentBlocks(
    tx,
    workspace,
    scopes,
    leaf,
    current
  );
  const result = editAgentBody({
    documentId: leaf.id,
    content: current,
    readable: new Set(readable.map((block) => block.id)),
    blocks: input.blocks,
    edit: input.edit,
    database: await authorizeDatabases(
      tx,
      workspace,
      scopes,
      leaf.id,
      listAgentDatabaseReferences(input.blocks)
    ),
  });
  if (
    input.blocks.length > 0 &&
    Buffer.byteLength(JSON.stringify(result.content)) > maxBodyBytes
  )
    throw new AgentInputError(
      'blocks',
      'The body would become too large. Write to another page'
    );

  const rootId = tree[0]!.id;
  const delta = ydoc.update(richTextContentSchema, result.content);
  if (!delta)
    return {
      ...result,
      revision: input.expectedRevision,
      rootId,
      changed: false,
    };
  const saved = await persistDocumentUpdate(
    tx,
    {
      documentId: leaf.id,
      workspaceId: workspace.id,
      userId: workspace.user.id,
      expectedRevision: input.expectedRevision,
      rootId,
    },
    delta,
    ydoc.getObject<RichTextContent>()
  );
  await recordAgentEvent(
    tx,
    keyId,
    workspace.id,
    workspace.user.accountId,
    input.action
  );
  return {
    ...result,
    revision: saved.updatedDocument.revision,
    rootId,
    changed: true,
  };
};
