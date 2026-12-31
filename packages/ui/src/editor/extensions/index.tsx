import { Bold } from '@tiptap/extension-bold';
import DocumentNode from '@tiptap/extension-document';
import { Italic } from '@tiptap/extension-italic';
import { Strike } from '@tiptap/extension-strike';
import TextNode from '@tiptap/extension-text';
import { Underline } from '@tiptap/extension-underline';

import { AtMenuExtension } from '@colanode/ui/editor/extensions/at-menu';
import { AutoJoiner } from '@colanode/ui/editor/extensions/auto-joiner';
import { BlockIndentExtension } from '@colanode/ui/editor/extensions/block-indent';
import { BlockSelectionExtension } from '@colanode/ui/editor/extensions/block-selection';
import { BlockquoteNode } from '@colanode/ui/editor/extensions/blockquote';
import { BulletListNode } from '@colanode/ui/editor/extensions/bullet-list';
import { CodeMark, notInCode } from '@colanode/ui/editor/extensions/code';
import { CodeBlockNode } from '@colanode/ui/editor/extensions/code-block';
import { ColorMark } from '@colanode/ui/editor/extensions/color';
import { ColumnResizeExtension } from '@colanode/ui/editor/extensions/column-resize';
import { ColumnListNode, ColumnNode } from '@colanode/ui/editor/extensions/columns';
import { CommanderExtension } from '@colanode/ui/editor/extensions/commander';
import { DatabaseNode } from '@colanode/ui/editor/extensions/database';
import { DeleteControlExtension } from '@colanode/ui/editor/extensions/delete-control';
import { DividerNode } from '@colanode/ui/editor/extensions/divider';
import { DropcursorExtension } from '@colanode/ui/editor/extensions/dropcursor';
import { EmbeddedDatabaseExtension } from '@colanode/ui/editor/extensions/embedded-database';
import { FileNode } from '@colanode/ui/editor/extensions/file';
import { FolderNode } from '@colanode/ui/editor/extensions/folder';
import { HardBreakNode } from '@colanode/ui/editor/extensions/hard-break';
import { Heading1Node } from '@colanode/ui/editor/extensions/heading1';
import { Heading2Node } from '@colanode/ui/editor/extensions/heading2';
import { Heading3Node } from '@colanode/ui/editor/extensions/heading3';
import { HighlightMark } from '@colanode/ui/editor/extensions/highlight';
import { IdExtension } from '@colanode/ui/editor/extensions/id';
import { KeptAttrsExtension } from '@colanode/ui/editor/extensions/kept-attrs';
import { LinkMark } from '@colanode/ui/editor/extensions/link';
import { ListItemNode } from '@colanode/ui/editor/extensions/list-item';
import { ListKeymapExtension } from '@colanode/ui/editor/extensions/list-keymap';
import { Markdown } from '@colanode/ui/editor/extensions/markdown';
import { MentionExtension } from '@colanode/ui/editor/extensions/mention';
import { MessageNode } from '@colanode/ui/editor/extensions/message';
import { OrderedListNode } from '@colanode/ui/editor/extensions/ordered-list';
import { PageNode } from '@colanode/ui/editor/extensions/page';
import { ParagraphNode } from '@colanode/ui/editor/extensions/paragraph';
import { ParserExtension } from '@colanode/ui/editor/extensions/parser';
import { PlaceholderExtension } from '@colanode/ui/editor/extensions/placeholder';
import { TabKeymapExtension } from '@colanode/ui/editor/extensions/tab-keymap';
import { TableNode } from '@colanode/ui/editor/extensions/table';
import { TableCellNode } from '@colanode/ui/editor/extensions/table-cell';
import { TableHeaderNode } from '@colanode/ui/editor/extensions/table-header';
import { TableRowNode } from '@colanode/ui/editor/extensions/table-row';
import { TaskItemNode } from '@colanode/ui/editor/extensions/task-item';
import { TaskListNode } from '@colanode/ui/editor/extensions/task-list';
import { TempFileNode } from '@colanode/ui/editor/extensions/temp-file';
import { TextAlignExtension } from '@colanode/ui/editor/extensions/text-align';
import { ToggleNode } from '@colanode/ui/editor/extensions/toggle';
import { TrailingNode } from '@colanode/ui/editor/extensions/trailing-node';

const BoldMark = Bold.extend({ group: notInCode });
const ItalicMark = Italic.extend({ group: notInCode });
const StrikethroughMark = Strike.extend({ group: notInCode });
const UnderlineMark = Underline.extend({ group: notInCode });

export {
  AtMenuExtension,
  BlockIndentExtension,
  BlockSelectionExtension,
  BlockquoteNode,
  BoldMark,
  BulletListNode,
  CodeBlockNode,
  CodeMark,
  ColorMark,
  ColumnListNode,
  ColumnNode,
  ColumnResizeExtension,
  CommanderExtension,
  DeleteControlExtension,
  DividerNode,
  DocumentNode,
  DropcursorExtension,
  EmbeddedDatabaseExtension,
  FileNode,
  TempFileNode,
  FolderNode,
  Heading1Node,
  Heading2Node,
  Heading3Node,
  HighlightMark,
  IdExtension,
  KeptAttrsExtension,
  ItalicMark,
  LinkMark,
  ListItemNode,
  ListKeymapExtension,
  MessageNode,
  OrderedListNode,
  PageNode,
  ParagraphNode,
  PlaceholderExtension,
  StrikethroughMark,
  TabKeymapExtension,
  TableNode,
  TableRowNode,
  TableHeaderNode,
  TableCellNode,
  TaskItemNode,
  TaskListNode,
  TextAlignExtension,
  TextNode,
  ToggleNode,
  TrailingNode,
  UnderlineMark,
  DatabaseNode,
  AutoJoiner,
  MentionExtension,
  HardBreakNode,
  ParserExtension,
  Markdown,
};
