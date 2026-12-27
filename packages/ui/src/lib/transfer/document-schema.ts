import { getSchema, type JSONContent } from '@tiptap/core';
import { Fragment, type Node as ProseMirrorNode } from '@tiptap/pm/model';

import {
  compareString,
  EditorNodeTypes,
  generateFractionalIndex,
  generateId,
  IdType,
} from '@colanode/core';
import {
  BlockIndentExtension,
  BlockquoteNode,
  BoldMark,
  BulletListNode,
  CodeBlockNode,
  CodeMark,
  ColorMark,
  ColumnListNode,
  ColumnNode,
  DatabaseNode,
  DividerNode,
  DocumentNode,
  FileNode,
  FolderNode,
  HardBreakNode,
  Heading1Node,
  Heading2Node,
  Heading3Node,
  HighlightMark,
  IdExtension,
  ItalicMark,
  LinkMark,
  ListItemNode,
  OrderedListNode,
  PageNode,
  ParagraphNode,
  StrikethroughMark,
  TableCellNode,
  TableHeaderNode,
  TableNode,
  TableRowNode,
  TaskItemNode,
  TaskListNode,
  TextAlignExtension,
  TextNode,
  ToggleNode,
  UnderlineMark,
} from '@colanode/ui/editor/extensions';

import type { TransferBlock } from './format';

let schema: ReturnType<typeof getSchema> | undefined;

/** What a page can hold: the blocks and marks of the document editor. */
export const getDocumentSchema = () =>
  (schema ??= getSchema([
    IdExtension,
    BlockIndentExtension,
    TextAlignExtension,
    DocumentNode,
    PageNode,
    FolderNode,
    FileNode,
    DatabaseNode,
    TextNode,
    ParagraphNode,
    HardBreakNode,
    Heading1Node,
    Heading2Node,
    Heading3Node,
    BlockquoteNode,
    BulletListNode,
    OrderedListNode,
    ListItemNode,
    TaskListNode,
    TaskItemNode,
    CodeBlockNode,
    TableNode,
    TableRowNode,
    TableCellNode,
    TableHeaderNode,
    DividerNode,
    ToggleNode,
    ColumnListNode,
    ColumnNode,
    LinkMark,
    BoldMark,
    ItalicMark,
    UnderlineMark,
    StrikethroughMark,
    CodeMark,
    ColorMark,
    HighlightMark,
  ]));

type Leaf = NonNullable<TransferBlock['content']>[number];
type Mark = NonNullable<Leaf['marks']>[number];

/** The blocks that hold text. Every other block holds blocks, or nothing. */
const isTextBlock = (type: string) => {
  const node = getDocumentSchema().nodes[type];
  return !!node && (node.inlineContent || type === 'horizontalRule');
};

/** Both become a paragraph or text before a body is written. */
const standIn = (type: string) =>
  type === EditorNodeTypes.TempFile ? EditorNodeTypes.Paragraph : type;

const groupByParent = (blocks: readonly TransferBlock[]) => {
  const children = new Map<string, TransferBlock[]>();
  for (const block of blocks) {
    const siblings = children.get(block.parentId);
    if (siblings) siblings.push(block);
    else children.set(block.parentId, [block]);
  }
  for (const siblings of children.values())
    siblings.sort((a, b) => compareString(a.index, b.index));
  return children;
};

const toEditorNode = (
  block: TransferBlock,
  children: ReadonlyMap<string, TransferBlock[]>
): JSONContent => {
  const type = standIn(block.type);
  if (!getDocumentSchema().nodes[type])
    throw new Error(`Unknown block ${type.slice(0, 64)}`);
  const inner = children.get(block.id) ?? [];
  // The editor passes over these, so nobody would know that they are there.
  if (isTextBlock(type) ? inner.length > 0 : block.content?.length)
    throw new Error(`Part of a ${type} would not be shown`);
  return {
    type,
    ...(block.attrs && { attrs: block.attrs }),
    content: isTextBlock(type)
      ? (block.content ?? []).map((leaf) =>
          leaf.type === 'mention'
            ? { type: 'text', text: '@' }
            : {
                type: leaf.type,
                ...(leaf.text && { text: leaf.text }),
                ...(leaf.attrs && { attrs: leaf.attrs }),
                ...(leaf.marks?.length && { marks: leaf.marks }),
              }
        )
      : inner.map((child) => toEditorNode(child, children)),
  } as JSONContent;
};

const findFault = (
  blocks: readonly TransferBlock[],
  children: ReadonlyMap<string, TransferBlock[]>
): string | null => {
  if (blocks.length === 0) return null;
  try {
    getDocumentSchema()
      .nodeFromJSON({
        type: 'doc',
        content: blocks.map((block) => toEditorNode(block, children)),
      })
      .check();
    return null;
  } catch (cause) {
    if (cause instanceof RangeError && /call stack/i.test(cause.message))
      return 'Blocks are nested too deep';
    return cause instanceof Error
      ? cause.message.slice(0, 200)
      : 'Unknown reason';
  }
};

/**
 * What keeps the editor from holding a body exactly as it is, or null. This
 * goes by the rules for content and marks, not only by the names of blocks.
 */
export const findBodyFault = (
  documentId: string,
  blocks: readonly TransferBlock[]
) => {
  const children = groupByParent(blocks);
  return findFault(children.get(documentId) ?? [], children);
};

export type BodyRepair = {
  code: 'formatting-left-out' | 'body-adjusted';
  detail?: string;
  count?: number;
};

const sameMarks = (a: readonly Mark[], b: readonly Mark[]) =>
  a.length === b.length && a.every((mark, position) => mark === b[position]);

/** The marks that may stand together, chosen as an import from Notion does. */
const fitMarks = (block: string, marks: readonly Mark[]): Mark[] => {
  const { nodes, marks: known } = getDocumentSchema();
  const allowed = marks.filter(
    (mark, position) =>
      known[mark.type] &&
      nodes[block]!.allowsMarkType(known[mark.type]!) &&
      // The inner one of two colours is the one that shows.
      !marks.slice(position + 1).some((later) => later.type === mark.type)
  );
  if (allowed.length < 2 || !allowed.some((mark) => mark.type === 'code'))
    return allowed;
  const linked = allowed.some((mark) => mark.type === 'link');
  return allowed.filter((mark) =>
    linked
      ? mark.type !== 'code'
      : mark.type === 'code' || !known.code!.excludes(known[mark.type]!)
  );
};

const fitLeaves = (
  block: string,
  leaves: readonly Leaf[],
  report: (repair: BodyRepair) => void
): Leaf[] =>
  leaves.flatMap((leaf): Leaf[] => {
    if (leaf.type === 'mention') return [leaf];
    if (leaf.type === 'hardBreak') {
      const { marks: _marks, ...plain } = leaf;
      return block === EditorNodeTypes.CodeBlock
        ? [{ type: 'text', text: '\n' }]
        : [plain];
    }
    // The editor has no text without a letter, and nothing is lost with it.
    if (!leaf.text) return [];
    const marks = leaf.marks ?? [];
    const kept = fitMarks(block, marks);
    if (!sameMarks(kept, marks)) {
      const lost = marks.find(
        (mark) => mark.type === 'link' && !kept.includes(mark)
      );
      report({
        code: 'formatting-left-out',
        ...(typeof lost?.attrs?.href === 'string' && {
          detail: lost.attrs.href.slice(0, 2_000),
        }),
      });
    }
    return [
      {
        type: 'text',
        text: leaf.text,
        ...(kept.length > 0 && { marks: kept }),
      },
    ];
  });

type Tree = { block: TransferBlock; children: Tree[] };

/** Rebuilds a block with what its rules ask for, or null when it cannot be. */
const fitTree = (
  block: TransferBlock,
  children: ReadonlyMap<string, TransferBlock[]>,
  report: (repair: BodyRepair) => void
): Tree | null => {
  const type = standIn(block.type);
  const node = getDocumentSchema().nodes[type];
  const inner = children.get(block.id) ?? [];
  if (!node) return null;
  if (isTextBlock(type)) {
    if (inner.length > 0) return null;
    if (!block.content || type === 'horizontalRule')
      return { block: { ...block, content: null }, children: [] };
    const content = fitLeaves(type, block.content, report);
    return { block: { ...block, content }, children: [] };
  }
  if (block.content?.length) return null;

  const fitted: Tree[] = [];
  let missing = false;
  const fill = (added: Fragment) => {
    added.forEach((child) => {
      missing = true;
      fitted.push(blankTree(child));
    });
  };
  let match = node.contentMatch;
  for (const child of inner) {
    const tree = fitTree(child, children, report);
    if (!tree) return null;
    const childNode = getDocumentSchema().nodes[standIn(child.type)]!;
    let next = match.matchType(childNode);
    if (!next) {
      const added = match.fillBefore(Fragment.from(childNode.create()));
      if (!added) return null;
      fill(added);
      next = match.matchFragment(added)!.matchType(childNode)!;
    }
    fitted.push(tree);
    match = next;
  }
  if (!match.validEnd) {
    const added = match.fillBefore(Fragment.empty, true);
    if (!added) return null;
    fill(added);
  }
  if (missing) report({ code: 'body-adjusted' });
  return { block, children: fitted };
};

const blankTree = (node: ProseMirrorNode): Tree => {
  const children: Tree[] = [];
  node.forEach((child) => children.push(blankTree(child)));
  return {
    block: {
      id: generateId(IdType.Block),
      type: node.type.name,
      parentId: '',
      index: '',
    },
    children,
  };
};

const standalone = new Set<string>([
  EditorNodeTypes.File,
  EditorNodeTypes.TempFile,
  EditorNodeTypes.Page,
  EditorNodeTypes.Folder,
  EditorNodeTypes.HorizontalRule,
  'database',
]);

/** A block and what is in it, as plain paragraphs in the order of reading. */
const flatten = (
  root: TransferBlock,
  children: ReadonlyMap<string, TransferBlock[]>,
  report: (repair: BodyRepair) => void
): Tree[] => {
  const flat: Tree[] = [];
  const pending = [root];
  while (pending.length > 0) {
    const block = pending.pop()!;
    pending.push(...[...(children.get(block.id) ?? [])].reverse());
    const { content: _content, attrs: _attrs, ...base } = block;
    if (standalone.has(block.type))
      flat.push({
        block: { ...base, ...(block.attrs && { attrs: block.attrs }) },
        children: [],
      });
    const type = EditorNodeTypes.Paragraph;
    const content = fitLeaves(type, block.content ?? [], report);
    if (!standalone.has(block.type) && content.length > 0)
      flat.push({ block: { ...base, type, content }, children: [] });
  }
  return flat;
};

/**
 * Makes a stored body one the editor can hold exactly. Pages that came from
 * Notion or an older version may break its rules and still open, so an export
 * puts them right and says so. Blocks without a fault stay as they are.
 */
export const fitBody = (
  documentId: string,
  blocks: readonly TransferBlock[]
): { blocks: readonly TransferBlock[]; repairs: BodyRepair[] } => {
  const children = groupByParent(blocks);
  const top = children.get(documentId) ?? [];
  if (!findFault(top, children)) return { blocks, repairs: [] };

  const fitted: TransferBlock[] = [];
  const repairs = new Map<string, BodyRepair & { count: number }>();
  // Neighbours keep their order, whatever was put between them.
  const add = (trees: readonly Tree[], parentId: string) => {
    let index: string | null = null;
    for (const { block, children: inner } of trees) {
      index = generateFractionalIndex(index, null);
      fitted.push({ ...block, parentId, index });
      add(inner, block.id);
    }
  };
  const keep = (block: TransferBlock): Tree => ({
    block,
    children: (children.get(block.id) ?? []).map(keep),
  });

  const trees = top.flatMap((block) => {
    if (!findFault([block], children)) return [keep(block)];
    let found: BodyRepair[] = [];
    const report = (repair: BodyRepair) => found.push(repair);
    let result: Tree[] | null = null;
    try {
      const tree = fitTree(block, children, report);
      result = tree && [tree];
    } catch {
      // Nested deeper than can be followed. The text is still there.
    }
    if (!result) {
      found = [{ code: 'body-adjusted' }];
      result = flatten(block, children, report);
    }
    for (const repair of found) {
      const key = `${repair.code} ${repair.detail ?? ''}`;
      const known = repairs.get(key);
      if (known) known.count++;
      else repairs.set(key, { ...repair, count: 1 });
    }
    return result;
  });
  add(trees, documentId);
  return { blocks: fitted, repairs: [...repairs.values()] };
};
