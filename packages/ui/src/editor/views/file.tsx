// Modified in the Tsuzunowa fork.
import { type NodeViewProps } from '@tiptap/core';
import { NodeViewWrapper } from '@tiptap/react';

import { FileBlock } from '@colanode/ui/components/files/file-block';
import { dragBlockByLink } from '@colanode/ui/editor/drag-block';
import { readImageLayout } from '@colanode/ui/lib/image-layout';

export const FileNodeView = ({ node, editor, getPos }: NodeViewProps) => {
  const id = node.attrs.id;
  if (!id) {
    return null;
  }

  return (
    <NodeViewWrapper>
      <FileBlock
        id={id}
        imageLayout={readImageLayout(node.attrs)}
        onLinkDragStart={dragBlockByLink(editor, getPos)}
      />
    </NodeViewWrapper>
  );
};
