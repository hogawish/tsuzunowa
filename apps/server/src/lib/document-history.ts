import {
  type Block,
  type DocumentContent,
  type DocumentHistoryChange,
  type DocumentHistoryResponse,
  getNodeModel,
} from '@colanode/core';
import { withBodyRead } from '@colanode/server/lib/body-reads';
import { chatPolicyAllowsNode } from '@colanode/server/lib/chat-policy';
import { documentHistoryCutoff } from '@colanode/server/lib/document-history-retention';
import { fetchNodeTree, mapNode } from '@colanode/server/lib/nodes';
import type { WorkspaceContext } from '@colanode/server/types/api';

const pageSize = 50;

const summarize = (block: Block) => ({
  type: block.type,
  text: block.content?.map((leaf) => leaf.text ?? '').join('') ?? '',
});

export const compareDocumentBodies = (
  before: DocumentContent,
  after: DocumentContent
): DocumentHistoryChange[] => {
  const previous = new Map(Object.entries(before.blocks ?? {}));
  const current = new Map(Object.entries(after.blocks ?? {}));
  const ordered = [...current].sort(([, a], [, b]) =>
    a.index.localeCompare(b.index)
  );
  const ids = new Set([...ordered.map(([id]) => id), ...previous.keys()]);
  const changes: DocumentHistoryChange[] = [];

  for (const id of ids) {
    const oldBlock = previous.get(id);
    const newBlock = current.get(id);
    const kind = !oldBlock
      ? 'added'
      : !newBlock
        ? 'removed'
        : !sameBlockContent(oldBlock, newBlock)
          ? 'changed'
          : oldBlock.parentId !== newBlock.parentId ||
              oldBlock.index !== newBlock.index
            ? 'moved'
            : null;

    if (kind) {
      changes.push({
        id,
        kind,
        before: oldBlock ? summarize(oldBlock) : null,
        after: newBlock ? summarize(newBlock) : null,
      });
    }
  }

  return changes;
};

// JSONB normalizes object key order in both inputs.
const sameBlockContent = (a: Block, b: Block) =>
  a.type === b.type &&
  JSON.stringify(a.content ?? null) === JSON.stringify(b.content ?? null) &&
  JSON.stringify(a.attrs ?? null) === JSON.stringify(b.attrs ?? null);

export const readDocumentHistory = async (
  workspace: WorkspaceContext,
  documentId: string,
  options: { before?: string; from?: string; to?: string }
): Promise<DocumentHistoryResponse | null> =>
  withBodyRead(async (trx) => {
    const policy = await trx
      .selectNoFrom(
        chatPolicyAllowsNode(documentId, workspace.id).as('allowed')
      )
      .executeTakeFirstOrThrow();
    if (!policy.allowed) return null;

    const ancestry = await fetchNodeTree(documentId, trx);
    if (ancestry.at(-1)?.workspace_id !== workspace.id) return null;
    const tree = ancestry.map(mapNode);
    const node = tree.at(-1);
    if (
      !node ||
      (node.type !== 'page' && node.type !== 'record') ||
      !getNodeModel(node.type).canUpdateDocument({
        node,
        tree,
        user: { ...workspace.user, workspaceId: workspace.id },
      })
    )
      return null;

    const history = trx
      .selectFrom('document_history')
      .innerJoin('documents', 'documents.id', 'document_history.document_id')
      .where('document_history.document_id', '=', documentId)
      .where('document_history.captured_at', '>', documentHistoryCutoff)
      .where('documents.workspace_id', '=', workspace.id);

    if (options.from && options.to) {
      const document = await trx
        .selectFrom('documents')
        .select('content')
        .where('id', '=', documentId)
        .where('workspace_id', '=', workspace.id)
        .executeTakeFirst();
      if (!document) return null;
      const rows = await history
        .select(['document_history.revision', 'document_history.content'])
        .where(
          'document_history.revision',
          'in',
          [options.from, options.to].filter(
            (revision) => revision !== 'current'
          )
        )
        .execute();
      const contents = new Map(rows.map((row) => [row.revision, row.content]));
      contents.set('current', document.content);
      const before = contents.get(options.from);
      const after = contents.get(options.to);
      if (!before || !after) return null;
      return {
        versions: [],
        nextCursor: null,
        comparison: compareDocumentBodies(before, after),
      };
    }

    let list = history.select(['document_history.revision', 'captured_at']);
    if (options.before)
      list = list.where('document_history.revision', '<', options.before);
    const rows = await list
      .orderBy('document_history.revision', 'desc')
      .limit(pageSize + 1)
      .execute();
    const versions = rows.slice(0, pageSize).map((row) => ({
      revision: row.revision,
      capturedAt: row.captured_at.toISOString(),
    }));
    return {
      versions,
      nextCursor:
        rows.length > pageSize ? (versions.at(-1)?.revision ?? null) : null,
      comparison: null,
    };
  });
