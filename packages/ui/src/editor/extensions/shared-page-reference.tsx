import { Node } from '@tiptap/core';
import {
  ReactNodeViewRenderer,
  NodeViewWrapper,
  type NodeViewProps,
} from '@tiptap/react';
import type { DragEvent } from 'react';

import { SharedDatabaseBlock } from '@colanode/ui/components/pages/shared-database';
import { embeddedDatabaseProps } from '@colanode/ui/editor/extensions/embedded-database';
import { FileRenderer } from '@colanode/ui/editor/renderers/file';
import { SharedPageLink } from '@colanode/ui/editor/renderers/shared-page-link';

const ReferenceView = ({ node, editor }: NodeViewProps) => {
  const { id, inline, linked, imageAlign, imageWidth } = node.attrs;
  // The place of a page or a file is not saved from here, so it does not move.
  // Dragging its link would add the address to the text instead.
  const keepInPlace = (event: DragEvent) => {
    if (editor.isEditable) event.preventDefault();
  };
  return (
    <NodeViewWrapper
      {...(node.type.name === 'database' &&
        (inline || linked) &&
        embeddedDatabaseProps)}
      data-id={id}
      className="outline-none"
      contentEditable={false}
    >
      {node.type.name === 'page' && (
        <div onDragStart={keepInPlace}>
          <SharedPageLink id={id} />
        </div>
      )}
      {node.type.name === 'database' && (
        <SharedDatabaseBlock id={id} inline={inline} linked={linked} />
      )}
      {node.type.name === 'file' && (
        <div onDragStart={keepInPlace}>
          <FileRenderer
            node={{ type: 'file', attrs: { id, imageAlign, imageWidth } }}
            keyPrefix={null}
          />
        </div>
      )}
    </NodeViewWrapper>
  );
};

export const sharedPageReferenceNodes = ['page', 'database', 'file'].map(
  (name) =>
    Node.create({
      name,
      group: 'block',
      atom: true,
      addAttributes: () => ({
        id: { default: null },
        inline: { default: false },
        linked: { default: false },
        imageAlign: { default: null },
        imageWidth: { default: null },
      }),
      renderHTML: () => ['div'],
      addNodeView: () => ReactNodeViewRenderer(ReferenceView),
    })
);
