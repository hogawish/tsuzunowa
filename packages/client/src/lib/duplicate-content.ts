import {
  Block,
  BlockLeaf,
  EditorNodeTypes,
  generateId,
  IdType,
  RichTextContent,
} from '@colanode/core';

// The id of these blocks is the id of the node they show, so a copy that
// means the same node has to keep it.
const nodeReferenceTypes = new Set<string>([
  EditorNodeTypes.Page,
  EditorNodeTypes.Folder,
  'database',
]);

export type DuplicateContentInput = {
  workspaceId: string;
  sourceId: string;
  targetId: string;
  content: RichTextContent;
  /** New file id by source file id. A note takes the place of any other. */
  fileIds: Map<string, string>;
  /** Names of the files that have no copy, for that note. */
  missingFiles?: Map<string, string>;
  /** New ids of the pages and folders copied along with this one. */
  nodeIds?: Map<string, string>;
  /** New block ids of every document copied along, by source document id. */
  blockIds?: Map<string, Map<string, string>>;
};

/** The blocks a reader sees: the ones reachable from the document itself. */
const reachableBlocks = (
  documentId: string,
  content: RichTextContent
): Block[] => {
  const children = new Map<string, Block[]>();
  for (const block of Object.values(content.blocks)) {
    const siblings = children.get(block.parentId);
    if (siblings) siblings.push(block);
    else children.set(block.parentId, [block]);
  }

  const blocks: Block[] = [];
  const seen = new Set<string>([documentId]);
  const pending = [documentId];
  while (pending.length > 0) {
    for (const block of children.get(pending.pop()!) ?? []) {
      if (seen.has(block.id)) continue;
      seen.add(block.id);
      blocks.push(block);
      pending.push(block.id);
    }
  }

  return blocks;
};

/** The files a body shows, and how many uploads never became a file. */
export const collectContentFiles = (
  documentId: string,
  content: RichTextContent
) => {
  const fileIds: string[] = [];
  let unfinishedUploads = 0;
  for (const block of reachableBlocks(documentId, content)) {
    if (block.type === EditorNodeTypes.File) fileIds.push(block.id);
    else if (block.type === EditorNodeTypes.TempFile) unfinishedUploads++;
  }
  return { fileIds, unfinishedUploads };
};

/** The databases a body shows, on their own or through a linked view. */
export const collectContentDatabases = (
  documentId: string,
  content: RichTextContent
): string[] =>
  reachableBlocks(documentId, content)
    .filter((block) => block.type === 'database')
    .map((block) => block.attrs?.sourceDatabaseId || block.id);

const missingFileNote = (block: Block, name?: string): Block => ({
  id: block.id,
  type: EditorNodeTypes.Paragraph,
  parentId: block.parentId,
  index: block.index,
  content: [
    {
      type: 'text',
      text: name ? `Attachment not copied: ${name}` : 'Attachment not copied',
    },
  ],
});

const escapeRegExp = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Hands out the ids the blocks of a copied body will have. */
export const planBlockIds = (
  sourceId: string,
  targetId: string,
  content: RichTextContent,
  fileIds: Map<string, string>,
  nodeIds: Map<string, string> = new Map()
): Map<string, string> => {
  const ids = new Map<string, string>([[sourceId, targetId]]);
  for (const block of reachableBlocks(sourceId, content)) {
    // An embedded view names its database in an attribute instead.
    const embedsDatabase =
      block.type === 'database' &&
      !!(block.attrs?.inline || block.attrs?.sourceDatabaseId);
    if (block.type === EditorNodeTypes.File) {
      ids.set(block.id, fileIds.get(block.id) ?? generateId(IdType.Block));
    } else if (nodeReferenceTypes.has(block.type) && !embedsDatabase) {
      ids.set(block.id, nodeIds.get(block.id) ?? block.id);
    } else {
      ids.set(block.id, generateId(IdType.Block));
    }
  }
  return ids;
};

/**
 * Rewrites a body for another document. Every block gets an id of its own, so
 * the two documents share nothing that an edit of one could reach in the
 * other.
 *
 * A database that lives inside the source is not copied and must stay where it
 * is. The block that shows it becomes a linked view of the same database: that
 * block has an id of its own and removing it leaves the database alone.
 */
export const duplicateContent = ({
  workspaceId,
  sourceId,
  targetId,
  content,
  fileIds,
  missingFiles,
  nodeIds = new Map(),
  blockIds,
}: DuplicateContentInput): RichTextContent => {
  // A column or a list item may hold nothing but the file, and one left empty
  // is not a body the editor can open. A note also shows where the file was.
  const source = reachableBlocks(sourceId, content).map((block) =>
    block.type === EditorNodeTypes.TempFile ||
    (block.type === EditorNodeTypes.File && !fileIds.has(block.id))
      ? missingFileNote(block, missingFiles?.get(block.id))
      : block
  );

  const ids =
    blockIds?.get(sourceId) ??
    planBlockIds(sourceId, targetId, content, fileIds, nodeIds);

  // Links between the pages that are copied together lead to the copies.
  const pageLink = new RegExp(
    `^((?:https?://[^/]+)?/${escapeRegExp(workspaceId)}/(?:shared/)?)([^/?#]+)(?=[/?#]|$)`
  );
  const rewriteHref = (href: string) => {
    const linked = pageLink.exec(href)?.[2];
    if (!linked) return href;
    const target = linked === sourceId ? targetId : nodeIds.get(linked);
    if (!target) return href;
    const linkedIds = linked === sourceId ? ids : blockIds?.get(linked);
    return href
      .replace(pageLink, (_, prefix: string) => prefix + target)
      .replace(
        /#block=([^&]+)$/,
        (_, id: string) => `#block=${linkedIds?.get(id) ?? id}`
      );
  };

  const duplicateLeaf = (leaf: BlockLeaf): BlockLeaf => {
    const copy = structuredClone(leaf);
    // The id tells one mention from another, not who is mentioned.
    if (copy.type === 'mention' && copy.attrs?.id)
      copy.attrs.id = generateId(IdType.Mention);
    for (const mark of copy.marks ?? []) {
      if (mark.type === 'link' && typeof mark.attrs?.href === 'string')
        mark.attrs.href = rewriteHref(mark.attrs.href);
    }
    return copy;
  };

  const blocks: Record<string, Block> = {};
  for (const block of source) {
    const id = ids.get(block.id)!;
    const copy: Block = {
      ...structuredClone(block),
      id,
      parentId: ids.get(block.parentId)!,
    };
    if (block.content) copy.content = block.content.map(duplicateLeaf);
    if (
      block.type === 'database' &&
      block.attrs?.inline &&
      !block.attrs.sourceDatabaseId
    ) {
      copy.attrs = { ...copy.attrs, sourceDatabaseId: block.id };
    }
    blocks[id] = copy;
  }

  return { type: 'rich_text', blocks };
};
