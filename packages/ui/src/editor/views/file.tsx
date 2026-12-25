// Modified in the Tsuzunowa fork.
import { type NodeViewProps } from '@tiptap/core';
import { NodeViewWrapper } from '@tiptap/react';
import { type MouseEvent, useEffect, useState } from 'react';

import { FileBlock } from '@colanode/ui/components/files/file-block';
import { dragBlockByLink } from '@colanode/ui/editor/drag-block';
import {
  type ImageAlignment,
  readImageLayout,
} from '@colanode/ui/lib/image-layout';

export const FileNodeView = ({
  node,
  editor,
  getPos,
  selected,
}: NodeViewProps) => {
  // A page that starts with an image has it selected before anybody does so.
  const [used, setUsed] = useState(editor.isFocused);
  useEffect(() => {
    const onFocus = () => setUsed(true);
    editor.on('focus', onFocus);
    return () => {
      editor.off('focus', onFocus);
    };
  }, [editor]);

  const id = node.attrs.id;
  if (!id) {
    return null;
  }

  const isShown = editor.isEditable && selected && used;
  const setImageAlign = (imageAlign: ImageAlignment) => {
    const pos = getPos();
    if (pos === undefined) return;
    // Unlike updateAttributes, this keeps the image selected, and with it the
    // field that made the change.
    editor.view.dispatch(
      editor.state.tr.setNodeAttribute(pos, 'imageAlign', imageAlign)
    );
  };

  return (
    <NodeViewWrapper
      className="relative"
      onClick={(event: MouseEvent) => {
        // A click opens the image, which keeps the editor from selecting it.
        const pos = getPos();
        if (
          pos !== undefined &&
          editor.isEditable &&
          event.target instanceof Element &&
          event.target.closest('[data-export-image-id]')
        )
          editor.commands.setNodeSelection(pos);
      }}
    >
      <FileBlock
        id={id}
        imageLayout={readImageLayout(node.attrs)}
        onImageAlignChange={isShown ? setImageAlign : undefined}
        onLinkDragStart={dragBlockByLink(editor, getPos)}
      />
    </NodeViewWrapper>
  );
};
