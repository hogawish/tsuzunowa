import { getSchema } from '@tiptap/core';
import { Fragment } from '@tiptap/pm/model';
import { describe, expect, it } from 'vitest';

import {
  buildEditorContent,
  mapContentsToBlocks,
} from '@colanode/client/lib/editor';
import {
  agentBackgroundColors,
  agentContainerColors,
  agentFilterOperators,
  agentOptionColors,
  agentTextColors,
  type AgentBlock,
  editAgentBody,
  findAgentStructureFault,
  generateId,
  IdType,
  listAgentDatabaseReferences,
  parseAgentBlocks,
  type RichTextContent,
  richTextContentSchema,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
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
  TextNode,
  ToggleNode,
  UnderlineMark,
} from '@colanode/ui/editor/extensions';
import { containerBackground } from '@colanode/ui/lib/container';
import {
  getFieldFilterOperators,
  nameFieldFilterOperators,
  selectOptionColors,
} from '@colanode/ui/lib/databases';
import { editorColors, editorTextColors } from '@colanode/ui/lib/editor';

// What an agent can write has to be what the editor of a page can hold, so
// these tests use the nodes and marks of the real editor.
const schema = getSchema([
  IdExtension,
  BlockIndentExtension,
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
]);

const documentId = generateId(IdType.Page);
const databaseId = generateId(IdType.Database);

const everything: AgentBlock[] = [
  { type: 'heading1', text: 'Title', background: 'yellow' },
  { type: 'heading2', text: 'Section' },
  { type: 'heading3', text: 'Part' },
  {
    type: 'paragraph',
    text: [
      'Plain, ',
      { text: 'bold red', bold: true, color: 'red' },
      { text: 'all', bold: true, italic: true, underline: true, strike: true },
      { text: 'link', link: 'https://example.test/a', bold: true },
      { text: 'mark', background: 'green', color: 'navy' },
      { text: 'code', code: true },
      ' and\na second line',
    ],
  },
  { type: 'paragraph', text: '' },
  {
    type: 'bulletList',
    items: [
      'One',
      { text: 'Two', children: [{ type: 'bulletList', items: ['Inner'] }] },
    ],
  },
  { type: 'orderedList', items: ['First', 'Second'] },
  { type: 'orderedList', start: 5, items: ['Fifth'] },
  {
    type: 'taskList',
    items: [{ text: 'Open' }, { text: 'Done', checked: true }],
  },
  { type: 'blockquote', text: 'Quote' },
  { type: 'horizontalRule' },
  {
    type: 'codeBlock',
    code: 'const a = 1;\n\nrun(a);',
    language: 'typescript',
  },
  {
    type: 'table',
    headerRow: true,
    headerColumn: true,
    rows: [
      ['', 'A'],
      ['1', { text: [{ text: 'x', bold: true }], background: 'blue' }],
    ],
  },
  {
    type: 'toggle',
    text: 'More',
    headingLevel: 2,
    children: [{ type: 'paragraph', text: 'Hidden at first' }],
  },
  { type: 'toggle', text: 'Empty' },
  {
    type: 'container',
    icon: '💡',
    background: 'brown',
    text: 'Note',
    children: [{ type: 'taskList', items: [{ text: 'In a container' }] }],
  },
  {
    type: 'columnList',
    columns: [
      [{ type: 'heading3', text: 'Left' }],
      [{ type: 'database', databaseId }],
      [],
    ],
    widths: [1, 2, 3],
  },
];

const write = (
  blocks: unknown,
  content: RichTextContent = { type: 'rich_text', blocks: {} }
) =>
  editAgentBody({
    documentId,
    content,
    readable: new Set(Object.keys(content.blocks)),
    blocks: parseAgentBlocks(blocks),
    edit: { type: 'insert', after: 'end' },
    database: (reference) => ({
      id: reference.databaseId,
      attrs: { inline: true },
    }),
  });

/** The body after it was saved, synced and read by another client. */
const synced = (content: RichTextContent) => {
  const document = new YDoc();
  document.update(richTextContentSchema, content);
  return new YDoc(
    encodeState(document.getState())
  ).getObject<RichTextContent>();
};

describe('bodies written by an agent', () => {
  it('are held by the editor exactly as they were written', () => {
    const { content } = write(everything);
    const stored = synced(content);
    const node = schema.nodeFromJSON(buildEditorContent(documentId, stored));
    expect(() => node.check()).not.toThrow();

    // Opening and saving the page changes nothing but what the editor adds to
    // a link.
    const saved = synced({
      type: 'rich_text',
      blocks: mapContentsToBlocks(
        documentId,
        node.toJSON().content,
        new Map(
          Object.values(stored.blocks).map((block) => [block.id, block.index])
        )
      ),
    });
    for (const block of Object.values(saved.blocks)) {
      if (Object.keys(block.attrs ?? {}).length === 0) delete block.attrs;
      for (const leaf of block.content ?? [])
        for (const mark of leaf.marks ?? [])
          if (mark.type === 'link') mark.attrs = { href: mark.attrs!.href };
    }
    expect(saved).toEqual(stored);
  });

  it('set how wide the columns are, and leave equal ones alone', () => {
    const widths = (given?: unknown[]) =>
      Object.values(
        write([
          {
            type: 'columnList',
            columns: [[], []],
            ...(given && { widths: given }),
          },
        ]).content.blocks
      )
        .filter(({ type }) => type === 'column')
        .map(({ attrs }) => attrs?.width);
    expect(widths([30, 90])).toEqual([0.5, 1.5]);
    expect(widths([50, 50])).toEqual([undefined, undefined]);
    expect(widths()).toEqual([undefined, undefined]);
    expect(() => widths([1])).toThrow('Has 1 widths for 2 columns');
    expect(() => widths([1, 0])).toThrow();
    expect(() => widths([1, 'wide'])).toThrow();
  });

  it('finds the databases in nested blocks', () => {
    expect(listAgentDatabaseReferences(everything)).toEqual([
      { path: 'blocks[16].columns[1][0]', databaseId, viewId: undefined },
    ]);
  });

  it('follows the content rules of every node of the editor', () => {
    const blocks = Object.values(schema.nodes).filter(
      (type) => type.isBlock && type.name !== 'doc'
    );
    const sample = new Map(blocks.map((type) => [type.name, type.create()]));
    const names = [...sample.keys()];
    const sequences = [
      [],
      ...names.map((first) => [first]),
      ...names.flatMap((first) => names.map((second) => [first, second])),
    ];
    const differences: string[] = [];
    for (const parent of [schema.topNodeType, ...blocks]) {
      // These hold no blocks at all, and an agent never writes into them.
      if (parent.isAtom && parent.name !== 'horizontalRule') continue;
      for (const sequence of sequences) {
        // An empty page, line or row is fine; the editor fills in a line.
        if (sequence.length === 0 && /^(doc|tableRow)$/.test(parent.name))
          continue;
        if (sequence.length === 0 && (parent.inlineContent || parent.isLeaf))
          continue;
        const held = parent.validContent(
          Fragment.from(sequence.map((name) => sample.get(name)!))
        );
        const fault = findAgentStructureFault(
          parent.name === 'doc' ? null : parent.name,
          sequence
        );
        if (held !== (fault === null))
          differences.push(`${parent.name}(${sequence.join(' ')}): ${fault}`);
      }
    }
    expect(differences).toEqual([]);
  });

  it('knows the colors and filters of the app', () => {
    const colors = editorColors.map(({ color }) => color);
    expect(['default', ...agentBackgroundColors].sort()).toEqual(colors.sort());
    expect(['default', ...agentTextColors].sort()).toEqual(
      editorTextColors.map(({ color }) => color).sort()
    );
    expect(agentContainerColors.map(containerBackground)).toEqual([
      ...agentContainerColors,
    ]);
    expect([...agentOptionColors].sort()).toEqual(
      selectOptionColors.map(({ value }) => value).sort()
    );
    for (const [type, operators] of Object.entries(agentFilterOperators))
      expect([type, [...operators].sort()]).toEqual([
        type,
        (type === 'name'
          ? nameFieldFilterOperators
          : getFieldFilterOperators(type as 'text')
        )
          .map(({ value }) => value)
          .sort(),
      ]);
  });
});
