import { isDeepStrictEqual } from 'node:util';

import {
  generateFractionalIndex,
  getNodeModel,
  IdType,
  richTextContentSchema,
  type Block,
  type NotionRepairFollowupInput,
  type RichTextContent,
} from '@colanode/core';
import { persistDocumentUpdate } from '@colanode/server/lib/documents';

import {
  readRepairBody,
  readRepairNode,
  repairConflict,
  repairDocumentState,
  repairHash,
  repairUnavailable,
  sameRepairAccess,
  type RepairContext,
  type RepairPreview,
} from './notion-repair-context';

const sourceLinkTypes = new Set([
  'file',
  'page',
  'folder',
  'database',
  'tempFile',
]);

export async function previewRowBodyRepair(
  ctx: RepairContext,
  candidate: Extract<NotionRepairFollowupInput, { kind: 'row-body' }>
): Promise<RepairPreview> {
  const source = await readRepairNode(ctx, candidate.sourcePageId);
  const target = await readRepairNode(ctx, candidate.targetRecordId);
  if (
    source.node.type !== 'page' ||
    target.node.type !== 'record' ||
    target.node.locked ||
    target.nodes.some((node) => node.type === 'database' && node.locked) ||
    !getNodeModel('record').canUpdateDocument({
      user: ctx.user,
      tree: target.nodes,
      node: target.node,
    })
  )
    throw repairUnavailable();

  if (
    target.row.parent_id !== candidate.targetDatabaseId ||
    target.node.databaseId !== candidate.targetDatabaseId
  )
    return {
      status: 'blocked',
      version: null,
      details: { reason: 'record-database-changed' },
    };

  if (!(await sameRepairAccess(ctx, source.nodes, target.nodes))) {
    return {
      status: 'blocked',
      version: null,
      details: { reason: 'different-access-scope' },
    };
  }

  const from = await readRepairBody(ctx, source.row.id);
  const to = await readRepairBody(ctx, target.row.id);
  const sourceBlocks = orderedTree(from.content, source.row.id);
  if (!sourceBlocks.length) throw repairConflict('The source page is empty.');

  const ids = new Map(
    sourceBlocks.map((block) => [
      block.id,
      repairHash([
        'notion-row-body-v1',
        ctx.user.workspaceId,
        source.row.id,
        target.row.id,
        block.id,
      ]).slice(0, 26) + IdType.Block,
    ])
  );
  const wanted = new Set(ids.values());
  const pasted = Object.values(to.content.blocks).filter((block) =>
    wanted.has(block.id)
  );
  const remaining = Object.values(to.content.blocks).filter(
    (block) => !wanted.has(block.id)
  );
  let index =
    remaining
      .filter((block) => block.parentId === target.row.id)
      .map((block) => block.index)
      .sort()
      .at(-1) ?? null;
  const attachmentLinks: { blockId: string; type: string; href: string }[] = [];
  const blocks = sourceBlocks.map((block): Block => {
    const top = block.parentId === source.row.id;
    if (top) index = generateFractionalIndex(index, null);
    const base = {
      id: ids.get(block.id)!,
      parentId: top ? target.row.id : ids.get(block.parentId)!,
      index: top ? index! : block.index,
    };
    if (!sourceLinkTypes.has(block.type)) return { ...block, ...base };

    // Keep the originals subject to their existing download and sharing rules.
    // Link back to the original block instead of moving or copying storage.
    const href =
      '/' +
      ctx.user.workspaceId +
      '/' +
      source.row.id +
      '#block=' +
      encodeURIComponent(block.id);
    attachmentLinks.push({ blockId: block.id, type: block.type, href });
    return {
      ...base,
      type: 'paragraph',
      content: [
        {
          type: 'text',
          text:
            block.type === 'file'
              ? 'Open original attachment'
              : 'Open original reference',
          marks: [{ type: 'link', attrs: { href } }],
        },
      ],
    };
  });
  const details = {
    sourceName: source.node.name,
    recordName: target.node.name,
    sourceRevision: from.revision,
    targetRevision: to.revision,
    sourceBody: from.content,
    currentTargetBody: to.content,
    attachmentLinks,
    proposedBlocks: blocks,
  };
  const version = [
    source.tree.map((node) => [node.id, node.revision]),
    target.tree.map((node) => [node.id, node.revision]),
    from.revision,
    to.revision,
  ];
  if (pasted.length) {
    const expected = new Map(blocks.map((block) => [block.id, block]));
    const topIds = (items: Block[]) =>
      items
        .filter((block) => block.parentId === target.row.id)
        .sort(byIndex)
        .map((block) => block.id);
    const same =
      pasted.length === blocks.length &&
      isDeepStrictEqual(topIds(pasted), topIds(blocks)) &&
      pasted.every((block) => {
        const wantedBlock = expected.get(block.id);
        if (!wantedBlock) return false;
        return isDeepStrictEqual(
          block,
          wantedBlock.parentId === target.row.id
            ? { ...wantedBlock, index: block.index }
            : wantedBlock
        );
      });
    if (!same)
      return {
        status: 'blocked',
        version,
        details: { ...details, reason: 'previous-copy-edited-or-incomplete' },
      };
    return { status: 'already-applied', version, details };
  }

  if (remaining.length && candidate.mode === 'fill-empty')
    return {
      status: 'blocked',
      version,
      details: { ...details, reason: 'record-already-has-a-body' },
    };

  return {
    status: 'ready',
    version,
    details,
    apply: async () => {
      const ydoc = await repairDocumentState(ctx, target.row.id, to);
      const next = {
        ...to.content,
        blocks: {
          ...to.content.blocks,
          ...Object.fromEntries(blocks.map((block) => [block.id, block])),
        },
      };
      const delta = ydoc.update(richTextContentSchema, next);
      if (!delta) throw repairConflict('The row body could not be updated.');
      await persistDocumentUpdate(
        ctx.trx,
        {
          documentId: target.row.id,
          rootId: target.row.root_id,
          workspaceId: ctx.user.workspaceId,
          userId: ctx.user.id,
          expectedRevision: to.revision,
        },
        delta,
        ydoc.getObject()
      );
      return [
        {
          type: 'document.updated',
          documentId: target.row.id,
          workspaceId: ctx.user.workspaceId,
        },
        {
          type: 'document.update.created',
          documentId: target.row.id,
          rootId: target.row.root_id,
          workspaceId: ctx.user.workspaceId,
        },
      ];
    },
  };
}

function orderedTree(body: RichTextContent, parentId: string): Block[] {
  const children = new Map<string, Block[]>();
  for (const [id, block] of Object.entries(body.blocks)) {
    if (id !== block.id || id === parentId)
      throw repairConflict('The source contains an invalid block ID.');
    const list = children.get(block.parentId) ?? [];
    list.push(block);
    children.set(block.parentId, list);
  }
  const ordered: Block[] = [];
  const visited = new Set<string>();
  const stack = (children.get(parentId) ?? []).sort(byIndex).reverse();
  while (stack.length) {
    const block = stack.pop()!;
    if (visited.has(block.id))
      throw repairConflict('The source contains a block cycle.');
    visited.add(block.id);
    ordered.push(block);
    for (const child of (children.get(block.id) ?? []).sort(byIndex).reverse())
      stack.push(child);
  }
  if (visited.size !== Object.keys(body.blocks).length)
    throw repairConflict(
      'Some source blocks are detached. Review the source page first.'
    );
  return ordered;
}

function byIndex(a: Block, b: Block) {
  return a.index < b.index
    ? -1
    : a.index > b.index
      ? 1
      : a.id.localeCompare(b.id);
}
