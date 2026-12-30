import { z } from 'zod/v4';

import {
  AgentInputError,
  parseAgentInput,
} from '@colanode/core/lib/agent-input';
import { resolveColumnWidths } from '@colanode/core/lib/column-widths';
import { EditorNodeTypes } from '@colanode/core/lib/constants';
import { readContainerIcon } from '@colanode/core/lib/container-icon';
import { generateId, IdType } from '@colanode/core/lib/id';
import { generateFractionalIndex } from '@colanode/core/lib/nodes';
import { compareString } from '@colanode/core/lib/utils';
import type { Block, BlockLeaf } from '@colanode/core/registry/block';
import type { RichTextContent } from '@colanode/core/registry/documents/rich-text';

/** What one request may add. A table counts every row, cell and paragraph. */
export const AGENT_BLOCK_LIMITS = {
  blocks: 3_000,
  characters: 200_000,
  depth: 10,
  columns: 6,
  tableRows: 200,
  tableColumns: 20,
} as const;

/** The highlight and block background colors of the editor. */
export const agentBackgroundColors = [
  'gray',
  'brown',
  'orange',
  'yellow',
  'green',
  'blue',
  'purple',
  'pink',
  'red',
] as const;
export const agentTextColors = [
  'black',
  'navy',
  ...agentBackgroundColors,
] as const;
export const agentContainerColors = agentBackgroundColors;

const linkSchema = z
  .string()
  .max(2_000)
  .refine((value) => {
    try {
      return ['http:', 'https:', 'mailto:', 'tel:'].includes(
        new URL(value).protocol
      );
    } catch {
      return false;
    }
  }, 'Use a complete http, https, mailto or tel address');

const textRunSchema = z.strictObject({
  text: z.string(),
  bold: z.boolean().optional(),
  italic: z.boolean().optional(),
  underline: z.boolean().optional(),
  strike: z.boolean().optional(),
  code: z.boolean().optional(),
  link: linkSchema.optional(),
  color: z.enum(agentTextColors).optional(),
  background: z.enum(agentBackgroundColors).optional(),
});

const richTextSchema = z.union(
  [z.string(), z.array(z.union([z.string(), textRunSchema])).max(1_000)],
  'Use a string, or a list of strings and {text, bold, link, ...} objects'
);

export type AgentRichText = z.infer<typeof richTextSchema>;

const background = z.enum(agentBackgroundColors).optional();
const children = z.lazy(() => z.array(agentBlockSchema)).optional();

const listItemSchema = z.union(
  [
    richTextSchema,
    z.strictObject({ text: richTextSchema, background, children }),
  ],
  'Use text, or {text, children}'
);
const tableCellSchema = z.union(
  [richTextSchema, z.strictObject({ text: richTextSchema, background })],
  'Use text, or {text, background}'
);

type ListItem =
  | AgentRichText
  | { text: AgentRichText; background?: string; children?: AgentBlock[] };

export type AgentBlock =
  | {
      type: 'paragraph' | 'heading1' | 'heading2' | 'heading3';
      text: AgentRichText;
      background?: string;
    }
  | { type: 'bulletList'; items: ListItem[] }
  | { type: 'orderedList'; items: ListItem[]; start?: number }
  | {
      type: 'taskList';
      items: {
        text: AgentRichText;
        checked?: boolean;
        background?: string;
        children?: AgentBlock[];
      }[];
    }
  | {
      type: 'blockquote';
      text?: AgentRichText;
      background?: string;
      children?: AgentBlock[];
    }
  | {
      type: 'container';
      text?: AgentRichText;
      icon?: string;
      background?: string;
      children?: AgentBlock[];
    }
  | { type: 'horizontalRule' }
  | { type: 'codeBlock'; code: string; language?: string }
  | {
      type: 'table';
      rows: (AgentRichText | { text: AgentRichText; background?: string })[][];
      headerRow?: boolean;
      headerColumn?: boolean;
    }
  | {
      type: 'toggle';
      text: AgentRichText;
      headingLevel?: 1 | 2 | 3;
      background?: string;
      children?: AgentBlock[];
    }
  | { type: 'columnList'; columns: AgentBlock[][]; widths?: number[] }
  | { type: 'database'; databaseId: string; viewId?: string };

const nodeIdSchema = z
  .string()
  .regex(/^[a-z0-9]{28}$/, 'Use an ID returned by the server');
const textBlock = <Type extends string>(type: Type) =>
  z.strictObject({ type: z.literal(type), text: richTextSchema, background });

const blockTypes = [
  textBlock('paragraph'),
  textBlock('heading1'),
  textBlock('heading2'),
  textBlock('heading3'),
  z.strictObject({
    type: z.literal('bulletList'),
    items: z.array(listItemSchema).min(1),
  }),
  z.strictObject({
    type: z.literal('orderedList'),
    items: z.array(listItemSchema).min(1),
    start: z.number().int().min(0).max(1_000_000).optional(),
  }),
  z.strictObject({
    type: z.literal('taskList'),
    items: z
      .array(
        z.strictObject({
          text: richTextSchema,
          checked: z.boolean().optional(),
          background,
          children,
        })
      )
      .min(1),
  }),
  z.strictObject({
    type: z.literal('blockquote'),
    text: richTextSchema.optional(),
    background,
    children,
  }),
  z.strictObject({
    type: z.literal('container'),
    text: richTextSchema.optional(),
    icon: z
      .string()
      .refine(
        (value) => readContainerIcon(value) !== null,
        'Use one emoji, or the ID of an uploaded icon image'
      )
      .optional(),
    background: z.enum(agentContainerColors).optional(),
    children,
  }),
  z.strictObject({ type: z.literal('horizontalRule') }),
  z.strictObject({
    type: z.literal('codeBlock'),
    code: z.string(),
    language: z
      .string()
      .regex(/^[A-Za-z0-9+#._-]{1,40}$/)
      .optional(),
  }),
  z.strictObject({
    type: z.literal('table'),
    rows: z
      .array(
        z.array(tableCellSchema).min(1).max(AGENT_BLOCK_LIMITS.tableColumns)
      )
      .min(1)
      .max(AGENT_BLOCK_LIMITS.tableRows),
    headerRow: z.boolean().optional(),
    headerColumn: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('toggle'),
    text: richTextSchema,
    headingLevel: z
      .union([z.literal(1), z.literal(2), z.literal(3)], 'Use 1, 2 or 3')
      .optional(),
    background,
    children,
  }),
  z.strictObject({
    type: z.literal('columnList'),
    columns: z
      .array(z.lazy(() => z.array(agentBlockSchema)))
      .min(2)
      .max(AGENT_BLOCK_LIMITS.columns),
    widths: z.array(z.number().positive().max(10_000)).optional(),
  }),
  z.strictObject({
    type: z.literal('database'),
    databaseId: nodeIdSchema,
    viewId: nodeIdSchema.optional(),
  }),
] as const;

const agentBlockSchema: z.ZodType<AgentBlock> = z.discriminatedUnion(
  'type',
  blockTypes,
  {
    error: (issue) =>
      issue.code === 'invalid_union'
        ? `Unknown block type. Use one of ${blockTypes
            .map(({ shape }) => shape.type.value)
            .join(', ')}`
        : undefined,
  }
);

/** Reads blocks as an agent writes them. IDs and order are never its task. */
export const parseAgentBlocks = (input: unknown): AgentBlock[] =>
  parseAgentInput(z.array(agentBlockSchema), input, 'blocks');

export type AgentDatabaseReference = {
  path: string;
  databaseId: string;
  viewId?: string;
};

type BlockDraft = Omit<Block, 'parentId' | 'index'> & {
  children?: BlockDraft[];
};

type CompileState = {
  blocks: number;
  characters: number;
  /** The block that shows a database. The server knows what may be shown. */
  database: (reference: AgentDatabaseReference) => Pick<Block, 'id' | 'attrs'>;
};

const markOrder = [
  'link',
  'bold',
  'code',
  'italic',
  'underline',
  'strike',
] as const;

const compileText = (
  input: AgentRichText,
  path: string,
  state: CompileState
): BlockLeaf[] => {
  const leaves: BlockLeaf[] = [];
  const runs = typeof input === 'string' ? [input] : input;
  runs.forEach((item, position) => {
    const run = typeof item === 'string' ? { text: item } : item;
    const at = typeof input === 'string' ? path : `${path}[${position}]`;
    state.characters += run.text.length;
    if (state.characters > AGENT_BLOCK_LIMITS.characters)
      throw new AgentInputError(
        at,
        `One request can hold ${AGENT_BLOCK_LIMITS.characters} characters`
      );
    const marks: NonNullable<BlockLeaf['marks']> = [];
    for (const type of markOrder) {
      if (type === 'link') {
        if (run.link) marks.push({ type, attrs: { href: run.link } });
      } else if (run[type]) marks.push({ type });
    }
    if (run.color) marks.push({ type: 'color', attrs: { color: run.color } });
    if (run.background)
      marks.push({ type: 'highlight', attrs: { highlight: run.background } });
    if (run.code && marks.length > 1)
      throw new AgentInputError(at, 'Code cannot have other formatting');

    // The editor keeps a line break as a node of its own.
    run.text.split(/\r\n|\r|\n/).forEach((text, line) => {
      if (line > 0) leaves.push({ type: 'hardBreak' });
      if (!text) return;
      const previous = leaves.at(-1);
      if (
        previous?.type === 'text' &&
        JSON.stringify(previous.marks ?? []) === JSON.stringify(marks)
      )
        previous.text += text;
      else
        leaves.push({
          type: 'text',
          text,
          ...(marks.length > 0 && { marks }),
        });
    });
  });
  return leaves;
};

const draft = (
  state: CompileState,
  path: string,
  type: string,
  rest: Partial<Omit<BlockDraft, 'type'>> = {}
): BlockDraft => {
  if (++state.blocks > AGENT_BLOCK_LIMITS.blocks)
    throw new AgentInputError(
      path,
      `One request can add ${AGENT_BLOCK_LIMITS.blocks} blocks`
    );
  const attrs = Object.fromEntries(
    Object.entries(rest.attrs ?? {}).filter(([, value]) => value !== undefined)
  );
  return {
    id: rest.id ?? generateId(IdType.Block),
    type,
    ...(Object.keys(attrs).length > 0 && { attrs }),
    ...(rest.content?.length && { content: rest.content }),
    ...(rest.children && { children: rest.children }),
  };
};

const compileBlocks = (
  blocks: readonly AgentBlock[],
  path: string,
  state: CompileState,
  depth: number
): BlockDraft[] => {
  if (blocks.length > 0 && depth > AGENT_BLOCK_LIMITS.depth)
    throw new AgentInputError(
      path,
      `Blocks can be nested ${AGENT_BLOCK_LIMITS.depth} levels deep`
    );
  return blocks.map((block, position) =>
    compileBlock(block, `${path}[${position}]`, state, depth)
  );
};

const compileBlock = (
  block: AgentBlock,
  path: string,
  state: CompileState,
  depth: number
): BlockDraft => {
  const paragraph = (text: AgentRichText, at: string) =>
    draft(state, at, EditorNodeTypes.Paragraph, {
      content: compileText(text, at, state),
    });
  const nested = (inner: readonly AgentBlock[] | undefined, at: string) =>
    compileBlocks(inner ?? [], at, state, depth + 1);

  switch (block.type) {
    case 'paragraph':
    case 'heading1':
    case 'heading2':
    case 'heading3':
      return draft(state, path, block.type, {
        attrs: { blockBackground: block.background },
        content: compileText(block.text, `${path}.text`, state),
      });
    case 'bulletList':
    case 'orderedList':
    case 'taskList': {
      const isTask = block.type === 'taskList';
      return draft(state, path, block.type, {
        attrs:
          block.type === 'orderedList'
            ? // Told to keep it, the editor also shows a number other than 1.
              { start: block.start ?? 1, preserveStart: !!block.start }
            : {},
        children: block.items.map((input, position) => {
          const at = `${path}.items[${position}]`;
          const item: Exclude<ListItem, AgentRichText> & {
            checked?: boolean;
          } =
            typeof input === 'string' || Array.isArray(input)
              ? { text: input }
              : input;
          return draft(
            state,
            at,
            isTask ? EditorNodeTypes.TaskItem : EditorNodeTypes.ListItem,
            {
              attrs: {
                blockBackground: item.background,
                ...(isTask && { checked: item.checked ?? false }),
              },
              children: [
                paragraph(item.text, `${at}.text`),
                ...nested(item.children, `${at}.children`),
              ],
            }
          );
        }),
      });
    }
    case 'blockquote':
    case 'container': {
      const inner = [
        ...(block.text === undefined
          ? []
          : [paragraph(block.text, `${path}.text`)]),
        ...nested(block.children, `${path}.children`),
      ];
      if (inner.length === 0)
        throw new AgentInputError(path, 'Give it text or children');
      return draft(state, path, EditorNodeTypes.Blockquote, {
        attrs: {
          blockBackground: block.background,
          ...(block.type === 'container' && {
            container: true,
            icon: block.icon,
          }),
        },
        children: inner,
      });
    }
    case 'horizontalRule':
      return draft(state, path, block.type);
    case 'codeBlock':
      state.characters += block.code.length;
      if (state.characters > AGENT_BLOCK_LIMITS.characters)
        throw new AgentInputError(
          `${path}.code`,
          `One request can hold ${AGENT_BLOCK_LIMITS.characters} characters`
        );
      return draft(state, path, block.type, {
        attrs: { language: block.language ?? 'plaintext' },
        content: block.code ? [{ type: 'text', text: block.code }] : [],
      });
    case 'table': {
      const width = block.rows[0]!.length;
      return draft(state, path, block.type, {
        children: block.rows.map((cells, row) => {
          const at = `${path}.rows[${row}]`;
          if (cells.length !== width)
            throw new AgentInputError(
              at,
              `Has ${cells.length} cells and the first row has ${width}`
            );
          return draft(state, at, EditorNodeTypes.TableRow, {
            children: cells.map((input, column) => {
              const cell =
                typeof input === 'string' || Array.isArray(input)
                  ? { text: input }
                  : input;
              const isHeader =
                (block.headerRow && row === 0) ||
                (block.headerColumn && column === 0);
              return draft(
                state,
                `${at}[${column}]`,
                isHeader
                  ? EditorNodeTypes.TableHeader
                  : EditorNodeTypes.TableCell,
                {
                  attrs: {
                    colspan: 1,
                    rowspan: 1,
                    backgroundColor: cell.background,
                  },
                  children: [paragraph(cell.text, `${at}[${column}]`)],
                }
              );
            }),
          });
        }),
      });
    }
    case 'toggle':
      return draft(state, path, block.type, {
        attrs: {
          blockBackground: block.background,
          headingLevel: block.headingLevel,
        },
        children: [
          paragraph(block.text, `${path}.text`),
          ...nested(block.children, `${path}.children`),
        ],
      });
    case 'columnList': {
      if (block.widths && block.widths.length !== block.columns.length)
        throw new AgentInputError(
          `${path}.widths`,
          `Has ${block.widths.length} widths for ${block.columns.length} columns`
        );
      const widths = resolveColumnWidths(block.widths ?? []);
      return draft(state, path, block.type, {
        children: block.columns.map((column, position) => {
          const at = `${path}.columns[${position}]`;
          return draft(state, at, EditorNodeTypes.Column, {
            attrs: { width: widths?.[position] },
            // An empty column still needs a line to write on.
            children:
              column.length > 0 ? nested(column, at) : [paragraph('', at)],
          });
        }),
      });
    }
    case 'database':
      return draft(
        state,
        path,
        'database',
        state.database({
          path,
          databaseId: block.databaseId,
          viewId: block.viewId,
        })
      );
  }
};

/** Every database that the blocks ask to show, wherever it is nested. */
export const listAgentDatabaseReferences = (
  blocks: readonly AgentBlock[]
): AgentDatabaseReference[] => {
  const references: AgentDatabaseReference[] = [];
  compileBlocks(
    blocks,
    'blocks',
    {
      blocks: 0,
      characters: 0,
      database: (reference) => {
        references.push(reference);
        return { id: reference.databaseId };
      },
    },
    1
  );
  return references;
};

/** The blocks that only one kind of block can hold. */
const heldBy: Record<string, readonly string[]> = {
  [EditorNodeTypes.ListItem]: [
    EditorNodeTypes.BulletList,
    EditorNodeTypes.OrderedList,
  ],
  [EditorNodeTypes.TaskItem]: [EditorNodeTypes.TaskList],
  [EditorNodeTypes.Column]: [EditorNodeTypes.ColumnList],
  [EditorNodeTypes.TableRow]: [EditorNodeTypes.Table],
  [EditorNodeTypes.TableCell]: [EditorNodeTypes.TableRow],
  [EditorNodeTypes.TableHeader]: [EditorNodeTypes.TableRow],
};
const partsOnly = new Set(Object.values(heldBy).flat());
const leadingParagraph = new Set<string>([
  EditorNodeTypes.Toggle,
  EditorNodeTypes.ListItem,
  EditorNodeTypes.TaskItem,
]);
const textOnly = new Set<string>([
  EditorNodeTypes.Paragraph,
  EditorNodeTypes.Heading1,
  EditorNodeTypes.Heading2,
  EditorNodeTypes.Heading3,
  EditorNodeTypes.CodeBlock,
  EditorNodeTypes.HorizontalRule,
]);

/**
 * What the editor would not accept in a parent, or null. These are the content
 * rules of the editor's nodes; a web test compares both.
 */
export const findAgentStructureFault = (
  parentType: string | null,
  childTypes: readonly string[]
): string | null => {
  if (parentType && textOnly.has(parentType))
    return `A ${parentType} holds no blocks`;
  for (const type of childTypes) {
    const holders = heldBy[type];
    if (holders ? !holders.includes(parentType ?? '') : false)
      return `A ${type} belongs in a ${holders!.join(' or ')}`;
    if (!holders && parentType && partsOnly.has(parentType))
      return `A ${parentType} cannot hold a ${type} directly`;
  }
  if (parentType === null) return null;
  if (childTypes.length === 0) return `A ${parentType} cannot be left empty`;
  if (parentType === EditorNodeTypes.ColumnList && childTypes.length < 2)
    return 'A columnList needs two columns; replace the whole columnList';
  if (
    leadingParagraph.has(parentType) &&
    childTypes[0] !== EditorNodeTypes.Paragraph
  )
    return `A ${parentType} must begin with a paragraph`;
  return null;
};

export type AgentBodyEdit =
  /** After one block, before all blocks of the page, or after all of them. */
  | { type: 'insert'; after: { blockId: string } | 'start' | 'end' }
  | { type: 'replace'; firstBlockId: string; lastBlockId: string }
  | { type: 'replace-all' };

export type AgentBodyResult = {
  content: RichTextContent;
  /** The new blocks at the level of the edit, in order. */
  createdIds: string[];
  removedIds: string[];
};

/** Indexes for new blocks. Existing ones change only if their order is broken. */
const orderSiblings = (siblings: readonly { index: string | null }[]) => {
  let previous: string | null = null;
  siblings.forEach((block, position) => {
    if (block.index === null || (previous && block.index <= previous)) {
      const next = siblings
        .slice(position + 1)
        .find(({ index }) => index !== null)?.index;
      block.index = generateFractionalIndex(
        previous,
        next && (!previous || next > previous) ? next : null
      );
    }
    previous = block.index;
  });
};

/**
 * Applies one edit to a body and leaves every other block as it is. An edit
 * that would remove a block outside `readable` is refused, because whoever
 * asked for it cannot know that the block is there.
 */
export const editAgentBody = (input: {
  documentId: string;
  content: RichTextContent;
  readable: ReadonlySet<string>;
  blocks: readonly AgentBlock[];
  edit: AgentBodyEdit;
  database: CompileState['database'];
}): AgentBodyResult => {
  const { documentId, readable, edit } = input;
  const existing = input.content.blocks;
  const childrenOf = new Map<string, Block[]>();
  for (const block of Object.values(existing)) {
    const siblings = childrenOf.get(block.parentId);
    if (siblings) siblings.push(block);
    else childrenOf.set(block.parentId, [block]);
  }
  const sorted = (parentId: string) =>
    [...(childrenOf.get(parentId) ?? [])].sort((a, b) =>
      compareString(a.index, b.index)
    );
  const locate = (id: string, path: string) => {
    const block = Object.hasOwn(existing, id) ? existing[id] : undefined;
    if (!block || !readable.has(id))
      throw new AgentInputError(path, 'This block is not in the body');
    return block;
  };

  let parentId = documentId;
  let start = 0;
  let end = 0;
  if (edit.type === 'insert') {
    if (typeof edit.after === 'object') {
      const anchor = locate(edit.after.blockId, 'after');
      parentId = anchor.parentId;
      start = end = sorted(parentId).indexOf(anchor) + 1;
    } else if (edit.after === 'end') start = end = sorted(documentId).length;
  } else if (edit.type === 'replace') {
    const first = locate(edit.firstBlockId, 'firstBlockId');
    const last = locate(edit.lastBlockId, 'lastBlockId');
    if (first.parentId !== last.parentId)
      throw new AgentInputError(
        'lastBlockId',
        'The first and the last block must be next to each other in the same parent'
      );
    parentId = first.parentId;
    const siblings = sorted(parentId);
    start = siblings.indexOf(first);
    end = siblings.indexOf(last) + 1;
    if (end <= start)
      throw new AgentInputError(
        'lastBlockId',
        'The last block comes before the first block'
      );
  } else end = sorted(documentId).length;

  const siblings = sorted(parentId);
  const removed = siblings.slice(start, end);
  const removedIds = new Set(removed.map(({ id }) => id));
  for (const block of removed)
    for (const child of childrenOf.get(block.id) ?? [])
      if (!removedIds.has(child.id)) {
        removedIds.add(child.id);
        removed.push(child);
      }
  const hidden = removed.filter(({ id }) => !readable.has(id)).length;
  if (hidden > 0)
    throw new AgentInputError(
      edit.type === 'replace' ? 'firstBlockId' : 'blocks',
      `This would remove ${hidden} block(s) that this key cannot read, such as a link to a page. Choose ranges without them`
    );

  const state: CompileState = {
    blocks: 0,
    characters: 0,
    database: input.database,
  };
  const drafts = compileBlocks(input.blocks, 'blocks', state, 1);

  const kept = { before: siblings.slice(0, start), after: siblings.slice(end) };
  const parentType =
    parentId === documentId ? null : (existing[parentId]?.type ?? null);
  const fault = findAgentStructureFault(parentType, [
    ...kept.before.map(({ type }) => type),
    ...drafts.map(({ type }) => type),
    ...kept.after.map(({ type }) => type),
  ]);
  if (
    fault &&
    // Bodies from an older import can break a rule that this edit does not.
    !findAgentStructureFault(
      parentType,
      siblings.map(({ type }) => type)
    )
  )
    throw new AgentInputError('blocks', fault);
  if (parentType === EditorNodeTypes.TableRow)
    throw new AgentInputError(
      'blocks',
      'A table keeps its cells; edit the blocks in a cell or replace the table'
    );

  const blocks: Record<string, Block> = {};
  for (const [id, block] of Object.entries(existing))
    if (!removedIds.has(id)) blocks[id] = block;

  const place = (items: readonly BlockDraft[], parent: string) => {
    let index: string | null = null;
    for (const item of items) {
      index = generateFractionalIndex(index, null);
      add(item, parent, index);
    }
  };
  const add = (item: BlockDraft, parent: string, index: string) => {
    if (Object.hasOwn(blocks, item.id))
      throw new AgentInputError(
        'blocks',
        `The database ${item.id} is already in this body. Give a viewId to show it again`
      );
    const { children: inner, ...block } = item;
    blocks[item.id] = { ...block, parentId: parent, index };
    place(inner ?? [], item.id);
  };

  const row = [
    ...kept.before.map(({ id, index }) => ({ id, index, item: null })),
    ...drafts.map((item) => ({ id: item.id, index: null, item })),
    ...kept.after.map(({ id, index }) => ({ id, index, item: null })),
  ] as { id: string; index: string | null; item: BlockDraft | null }[];
  orderSiblings(row);
  for (const { id, index, item } of row) {
    if (item) add(item, parentId, index!);
    else if (blocks[id] && blocks[id].index !== index)
      blocks[id] = { ...blocks[id], index: index! };
  }

  return {
    content: { type: 'rich_text', blocks },
    createdIds: drafts.map(({ id }) => id),
    removedIds: [...removedIds],
  };
};
