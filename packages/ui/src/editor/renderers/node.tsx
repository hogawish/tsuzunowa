import { JSONContent } from '@tiptap/core';
import { ReactElement } from 'react';
import { match } from 'ts-pattern';

import { getBlockIndent } from '@colanode/core';
import { SharedDatabaseBlock } from '@colanode/ui/components/pages/shared-database';
import { BlockquoteRenderer } from '@colanode/ui/editor/renderers/blockquote';
import { BulletListRenderer } from '@colanode/ui/editor/renderers/bullet-list';
import { CodeBlockRenderer } from '@colanode/ui/editor/renderers/code-block';
import { DocumentRenderer } from '@colanode/ui/editor/renderers/document';
import { FileRenderer } from '@colanode/ui/editor/renderers/file';
import { HardBreakRenderer } from '@colanode/ui/editor/renderers/hard-break';
import { Heading1Renderer } from '@colanode/ui/editor/renderers/heading1';
import { Heading2Renderer } from '@colanode/ui/editor/renderers/heading2';
import { Heading3Renderer } from '@colanode/ui/editor/renderers/heading3';
import { ListItemRenderer } from '@colanode/ui/editor/renderers/list-item';
import { MarkRenderer } from '@colanode/ui/editor/renderers/mark';
import { MentionRenderer } from '@colanode/ui/editor/renderers/mention';
import { MessageRenderer } from '@colanode/ui/editor/renderers/message';
import { NodeChildrenRenderer } from '@colanode/ui/editor/renderers/node-children';
import { OrderedListRenderer } from '@colanode/ui/editor/renderers/ordered-list';
import { ParagraphRenderer } from '@colanode/ui/editor/renderers/paragraph';
import { SharedPageLink } from '@colanode/ui/editor/renderers/shared-page-link';
import { TableRenderer } from '@colanode/ui/editor/renderers/table';
import { TableCellRenderer } from '@colanode/ui/editor/renderers/table-cell';
import { TableHeaderRenderer } from '@colanode/ui/editor/renderers/table-header';
import { TableRowRenderer } from '@colanode/ui/editor/renderers/table-row';
import { TaskItemRenderer } from '@colanode/ui/editor/renderers/task-item';
import { TaskListRenderer } from '@colanode/ui/editor/renderers/task-list';
import { TextRenderer } from '@colanode/ui/editor/renderers/text';
import { ToggleRenderer } from '@colanode/ui/editor/renderers/toggle';
import { blockIndentStyle } from '@colanode/ui/lib/block-indent';
import { columnTracksStyle } from '@colanode/ui/lib/column-widths';

interface NodeRendererProps {
  node: JSONContent;
  keyPrefix: string | null;
}

export const NodeRenderer = ({
  node,
  keyPrefix,
}: NodeRendererProps): ReactElement => {
  const indent = getBlockIndent(node.attrs);
  const block = <BlockRenderer node={node} keyPrefix={keyPrefix} />;
  return indent ? (
    <div style={{ marginInlineStart: blockIndentStyle(indent) }}>{block}</div>
  ) : (
    block
  );
};

const BlockRenderer = ({
  node,
  keyPrefix,
}: NodeRendererProps): ReactElement => {
  return (
    <MarkRenderer node={node}>
      {match(node.type)
        .with('message', () => (
          <MessageRenderer node={node} keyPrefix={keyPrefix} />
        ))
        .with('doc', () => (
          <DocumentRenderer node={node} keyPrefix={keyPrefix} />
        ))
        .with('text', () => <TextRenderer node={node} />)
        .with('paragraph', () => (
          <ParagraphRenderer node={node} keyPrefix={keyPrefix} />
        ))
        .with('heading1', () => (
          <Heading1Renderer node={node} keyPrefix={keyPrefix} />
        ))
        .with('heading2', () => (
          <Heading2Renderer node={node} keyPrefix={keyPrefix} />
        ))
        .with('heading3', () => (
          <Heading3Renderer node={node} keyPrefix={keyPrefix} />
        ))
        .with('blockquote', () => (
          <BlockquoteRenderer node={node} keyPrefix={keyPrefix} />
        ))
        .with('bulletList', () => (
          <BulletListRenderer node={node} keyPrefix={keyPrefix} />
        ))
        .with('orderedList', () => (
          <OrderedListRenderer node={node} keyPrefix={keyPrefix} />
        ))
        .with('listItem', () => (
          <ListItemRenderer node={node} keyPrefix={keyPrefix} />
        ))
        .with('taskList', () => (
          <TaskListRenderer node={node} keyPrefix={keyPrefix} />
        ))
        .with('taskItem', () => (
          <TaskItemRenderer node={node} keyPrefix={keyPrefix} />
        ))
        .with('codeBlock', () => (
          <CodeBlockRenderer node={node} keyPrefix={keyPrefix} />
        ))
        .with('horizontalRule', () => (
          <hr data-document-block={node.attrs?.id} className="my-4" />
        ))
        .with('toggle', () => (
          <ToggleRenderer node={node} keyPrefix={keyPrefix} />
        ))
        .with('columnList', () => (
          <div
            data-type="columnList"
            data-document-block={node.attrs?.id}
            style={columnTracksStyle(
              node.content?.map((column) => column.attrs?.width) ?? []
            )}
          >
            <div data-column-grid="">
              <NodeChildrenRenderer node={node} keyPrefix={keyPrefix} />
            </div>
          </div>
        ))
        .with('column', () => (
          <div data-type="column" data-document-block={node.attrs?.id}>
            <NodeChildrenRenderer node={node} keyPrefix={keyPrefix} />
          </div>
        ))
        .with('file', () => <FileRenderer node={node} keyPrefix={keyPrefix} />)
        .with('page', () => <SharedPageLink id={node.attrs?.id} />)
        .with('database', () => (
          <SharedDatabaseBlock
            id={node.attrs?.id}
            inline={node.attrs?.inline}
            linked={node.attrs?.linked}
          />
        ))
        .with('mention', () => (
          <MentionRenderer node={node} keyPrefix={keyPrefix} />
        ))
        .with('hardBreak', () => (
          <HardBreakRenderer node={node} keyPrefix={keyPrefix} />
        ))
        .with('table', () => (
          <TableRenderer node={node} keyPrefix={keyPrefix} />
        ))
        .with('tableRow', () => (
          <TableRowRenderer node={node} keyPrefix={keyPrefix} />
        ))
        .with('tableCell', () => (
          <TableCellRenderer node={node} keyPrefix={keyPrefix} />
        ))
        .with('tableHeader', () => (
          <TableHeaderRenderer node={node} keyPrefix={keyPrefix} />
        ))
        .otherwise(() => null)}
    </MarkRenderer>
  );
};
