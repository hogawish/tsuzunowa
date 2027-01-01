import { createHash } from 'node:crypto';

import {
  generateFractionalIndex,
  generateId,
  getIdType,
  IdType,
  parseNotionSourceUrl,
  type Block,
  type BlockLeaf,
  type RichTextContent,
} from '@colanode/core';

import { DESTINATION_LINK_ATTRIBUTE } from './destination';

type Blocks = Record<string, Block>;

export const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

const byIndex = (a: Block, b: Block) =>
  a.index < b.index ? -1 : a.index > b.index ? 1 : a.id < b.id ? -1 : 1;

/** Blocks in reading order, each with its depth. */
export function ordered(owner: string, blocks: Blocks) {
  const children = new Map<string, Block[]>();
  for (const block of Object.values(blocks)) {
    const siblings = children.get(block.parentId);
    if (siblings) siblings.push(block);
    else children.set(block.parentId, [block]);
  }
  const found: { block: Block; depth: number }[] = [];
  const seen = new Set<string>();
  const read = (parent: string, depth: number) => {
    for (const block of (children.get(parent) ?? []).sort(byIndex)) {
      if (seen.has(block.id)) continue;
      seen.add(block.id);
      found.push({ block, depth });
      read(block.id, depth + 1);
    }
  };
  read(owner, 0);
  return found;
}

const shownNode = new Set(['file', 'page', 'folder', 'database', 'tempFile']);

const nodeIds = new Set([
  IdType.File,
  IdType.Page,
  IdType.Folder,
  IdType.Database,
]);

/** Attributes without the empty ones an editor fills in, in a fixed order. */
const settings = (attrs: object | null | undefined, skip: string[] = []) =>
  Object.entries(attrs ?? {})
    .filter(
      ([key, value]) =>
        !skip.includes(key) &&
        value !== null &&
        value !== undefined &&
        value !== false
    )
    .sort(([a], [b]) => (a < b ? -1 : 1));

function text(leaves: BlockLeaf[] | null | undefined) {
  const runs: { words: string; look: string }[] = [];
  for (const leaf of leaves ?? []) {
    const look = JSON.stringify([
      leaf.type,
      settings(leaf.attrs, ['id']),
      (leaf.marks ?? [])
        .map((mark) => [
          mark.type,
          settings(mark.attrs, ['target', 'rel', 'class']),
        ])
        .sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1)),
    ]);
    const last = runs.at(-1);
    if (last?.look === look && leaf.type === 'text')
      last.words += leaf.text ?? '';
    else runs.push({ words: leaf.text ?? '', look });
  }
  return runs.filter(({ words, look }) => words || !look.startsWith('["text"'));
}

/** What a block shows. The ID counts only where it names what is shown. */
const appearance = (block: Block) => [
  block.type,
  shownNode.has(block.type)
    ? (block.attrs?.sourceDatabaseId ?? block.attrs?.id ?? block.id)
    : '',
  settings(block.attrs, ['id', 'sourceViewId', 'inline']),
  text(block.content),
];

/**
 * A body as people see it, to tell whether two are the same. The editor saves
 * a page it opened in its own way, adds and removes empty paragraphs and gives
 * blocks new places, and none of that is a change somebody made.
 */
export function bodyDigest(owner: string, body?: RichTextContent | null) {
  const seen = ordered(owner, body?.blocks ?? {})
    .map(({ block, depth }) => ({
      empty: block.type === 'paragraph' && !text(block.content).length,
      look: [depth, ...appearance(block)],
    }))
    .filter(({ empty }) => !empty);
  return digest(seen.map(({ look }) => look));
}

export type BodyLinks = {
  /** Where a node of the source is, or will be, in Tsuzunowa. */
  node(id: string): string | undefined;
  /** The same for the Notion page or database of that ID. */
  notion(id: string): string | undefined;
  /** The address in Notion of a node that is not in Tsuzunowa. */
  notionUrl(id: string): string | undefined;
  /** What to call a node that is not in Tsuzunowa. */
  name(id: string): string | undefined;
  workspaceId: string;
};

/**
 * The body of a source page, as the body of the page it is for. A block that
 * is already there keeps its ID, so links and comments still find it.
 */
export function redoneBody(
  source: { id: string; body: RichTextContent | undefined },
  target: { id: string; body: RichTextContent | null },
  links: BodyLinks,
  /** Blocks in the target that are not in the import and must stay. */
  keep: Block[] = []
): { blocks: Blocks; missing: string[] } {
  const missing: string[] = [];
  const href = (id: string, hash = '') =>
    '/' + links.workspaceId + '/' + id + hash;
  const leaf = (from: BlockLeaf): BlockLeaf => {
    if (!from.marks) return from;
    const marks = from.marks.flatMap((mark) => {
      if (mark.type !== 'link') return [mark];
      const { [DESTINATION_LINK_ATTRIBUTE]: planned, ...attrs } =
        mark.attrs ?? {};
      const address = String(attrs.href ?? '');
      const inside =
        typeof planned === 'string'
          ? planned
          : /^\/[a-z0-9]{28}\/([a-z0-9]{28})(?:#block=[a-z0-9]+)?$/.exec(
              address
            )?.[1];
      if (inside) {
        const id = links.node(inside);
        if (id) return [{ ...mark, attrs: { ...attrs, href: href(id) } }];
        missing.push(links.name(inside) ?? inside);
        const original = links.notionUrl(inside);
        return original
          ? [{ ...mark, attrs: { ...attrs, href: original } }]
          : [];
      }
      const notion = parseNotionSourceUrl(address);
      const id = notion && links.notion(notion.id);
      return [id ? { ...mark, attrs: { ...attrs, href: href(id) } } : mark];
    });
    return { ...from, marks };
  };

  const made = ordered(source.id, source.body?.blocks ?? {}).map(
    ({ block }): Block => {
      const next: Block = {
        ...block,
        ...(block.content && { content: block.content.map(leaf) }),
      };
      if (!shownNode.has(block.type)) return next;
      const shown = String(
        block.attrs?.sourceDatabaseId ?? block.attrs?.id ?? block.id
      );
      const id = links.node(shown);
      if (!id) {
        missing.push(links.name(shown) ?? shown);
        const original = links.notionUrl(shown);
        return {
          // Never the ID of a node: removing that node would take the text along.
          id: block.id === shown ? generateId(IdType.Block) : block.id,
          type: 'paragraph',
          parentId: block.parentId,
          index: block.index,
          content: [
            {
              type: 'text',
              text: links.name(shown) || original || shown,
              ...(original && {
                marks: [{ type: 'link', attrs: { href: original } }],
              }),
            },
          ],
        };
      }
      if (!block.attrs?.sourceDatabaseId)
        return {
          ...next,
          id: block.id === shown ? id : block.id,
          attrs: { ...block.attrs, id },
        };
      const { sourceViewId, ...attrs } = block.attrs;
      const view = sourceViewId && links.node(String(sourceViewId));
      return {
        ...next,
        attrs: {
          ...attrs,
          sourceDatabaseId: id,
          ...(view && { sourceViewId: view }),
        },
      };
    }
  );

  // First blocks that look the same, then ones of the same kind, each in
  // reading order below the same parent.
  const present = ordered(target.id, target.body?.blocks ?? {}).map(
    ({ block }) => block
  );
  // Text under the ID of a node would go away with that node.
  const free = new Set(
    present.filter(
      ({ id, type }) => !shownNode.has(type) && !nodeIds.has(getIdType(id))
    )
  );
  const looks = new Map(present.map((b) => [b, JSON.stringify(appearance(b))]));
  const ids = new Map([[source.id, target.id]]);
  const oldIds = ordered(source.id, source.body?.blocks ?? {}).map(
    ({ block }) => block.id
  );
  const children = new Map<string, number[]>();
  made.forEach((block, n) => {
    const siblings = children.get(block.parentId) ?? [];
    siblings.push(n);
    children.set(block.parentId, siblings);
  });
  const settle = (parent: string) => {
    const under = children.get(parent) ?? [];
    const place = ids.get(parent)!;
    const take = (n: number, fits: (block: Block) => boolean) => {
      for (const block of free)
        if (block.parentId === place && fits(block)) {
          free.delete(block);
          ids.set(oldIds[n]!, block.id);
          return;
        }
    };
    const plain = under.filter((n) => {
      if (!shownNode.has(made[n]!.type)) return true;
      ids.set(oldIds[n]!, made[n]!.id);
      return false;
    });
    for (const n of plain) {
      const look = JSON.stringify(appearance(made[n]!));
      take(n, (block) => looks.get(block) === look);
    }
    for (const n of plain)
      if (!ids.has(oldIds[n]!)) take(n, ({ type }) => type === made[n]!.type);
    for (const n of plain)
      if (!ids.has(oldIds[n]!)) ids.set(oldIds[n]!, made[n]!.id);
    for (const n of under) settle(oldIds[n]!);
  };
  settle(source.id);

  const blocks: Blocks = {};
  made.forEach((block, n) => {
    const id = ids.get(oldIds[n]!)!;
    blocks[id] = {
      ...block,
      id,
      parentId: ids.get(block.parentId)!,
      ...(block.attrs && {
        attrs: {
          ...block.attrs,
          ...('id' in block.attrs && { id }),
        },
      }),
    };
  });
  // Kept at the end, in the order they had.
  let index =
    Object.values(blocks)
      .filter((block) => block.parentId === target.id)
      .map((block) => block.index)
      .sort()
      .at(-1) ?? null;
  for (const block of keep) {
    index = generateFractionalIndex(index, null);
    blocks[block.id] = { ...block, parentId: target.id, index };
  }
  return { blocks, missing };
}
