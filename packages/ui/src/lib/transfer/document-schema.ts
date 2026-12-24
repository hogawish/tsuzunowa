import { getSchema } from '@tiptap/core';
import { Node as ProseMirrorNode } from '@tiptap/pm/model';

import { buildEditorContent } from '@colanode/client/lib';
import {
  EditorNodeTypes,
  generateFractionalIndex,
  generateId,
  IdType,
  type Block,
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
  TextNode,
  ToggleNode,
  UnderlineMark,
} from '@colanode/ui/editor/extensions';

let schema: ReturnType<typeof getSchema> | undefined;

/** What a page can hold: the blocks and marks of the document editor. */
export const getDocumentSchema = () =>
  (schema ??= getSchema([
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
  ]));

/** Whether the editor can open a body. One unknown name leaves it blank. */
export const canOpenBody = (
  documentId: string,
  blocks: Record<string, Block>
) => {
  try {
    ProseMirrorNode.fromJSON(
      getDocumentSchema(),
      buildEditorContent(documentId, { type: 'rich_text', blocks })
    );
    return true;
  } catch {
    return false;
  }
};

const standalone = new Set<string>([
  EditorNodeTypes.File,
  EditorNodeTypes.Page,
  EditorNodeTypes.Folder,
  EditorNodeTypes.HorizontalRule,
  'database',
]);

/** The text of a body as plain paragraphs, in the order it was given. */
export const flattenBody = (
  documentId: string,
  blocks: readonly Block[]
): Record<string, Block> => {
  const flat: Record<string, Block> = {};
  let index: string | null = null;
  for (const block of blocks) {
    const text = (block.content ?? []).map((leaf) => leaf.text ?? '').join('');
    const keep = standalone.has(block.type);
    if (!keep && !text) continue;
    index = generateFractionalIndex(index, null);
    const id = keep ? block.id : generateId(IdType.Block);
    flat[id] = {
      id,
      type: keep ? block.type : EditorNodeTypes.Paragraph,
      parentId: documentId,
      index,
      ...(keep && block.attrs && { attrs: block.attrs }),
      ...(!keep && { content: [{ type: 'text', text }] }),
    };
  }
  return flat;
};
