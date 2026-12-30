export const EditorNodeTypes = {
  Paragraph: 'paragraph',
  Heading1: 'heading1',
  Heading2: 'heading2',
  Heading3: 'heading3',
  Blockquote: 'blockquote',
  BulletList: 'bulletList',
  CodeBlock: 'codeBlock',
  ListItem: 'listItem',
  OrderedList: 'orderedList',
  TaskList: 'taskList',
  TaskItem: 'taskItem',
  Toggle: 'toggle',
  ColumnList: 'columnList',
  Column: 'column',
  HorizontalRule: 'horizontalRule',
  Page: 'page',
  File: 'file',
  Folder: 'folder',
  TempFile: 'tempFile',
  Table: 'table',
  TableHeader: 'tableHeader',
  TableCell: 'tableCell',
  TableRow: 'tableRow',
};

export type ToggleHeadingLevel = 1 | 2 | 3;

export const getToggleHeadingLevel = (
  value: unknown
): ToggleHeadingLevel | null =>
  value === 1 || value === 2 || value === 3 ? value : null;

/** How many levels a block sits below the paragraph it is nested under. */
export const MAX_BLOCK_INDENT = 32;
export const getBlockIndent = (
  attrs: Record<string, unknown> | null | undefined
): number => {
  const value = attrs?.indent;
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? Math.min(value, MAX_BLOCK_INDENT)
    : 0;
};

export type SortDirection = 'asc' | 'desc';

export const ZOD_TEXT_DESCRIPTION = 'text';

/** Runs of a block's text, stored as one text that several people can write in. */
export const ZOD_LEAVES_DESCRIPTION = 'leaves';
/** Blocks by id. One that is removed stays for what others are writing in it. */
export const ZOD_BLOCKS_DESCRIPTION = 'blocks';
