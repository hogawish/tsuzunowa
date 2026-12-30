import { JSONContent } from '@tiptap/core';
import type { ComponentProps, CSSProperties } from 'react';

import { readContainerImage } from '@colanode/core';
import { useContainerIconImage } from '@colanode/ui/components/documents/container-icons';
import { defaultClasses } from '@colanode/ui/editor/classes';
import { NodeChildrenRenderer } from '@colanode/ui/editor/renderers/node-children';
import { blockBackgroundClass } from '@colanode/ui/lib/block-formatting';
import { containerAttributes } from '@colanode/ui/lib/container';

interface BlockquoteRendererProps {
  node: JSONContent;
  keyPrefix: string | null;
}

const ImageContainer = ({
  image,
  ...props
}: ComponentProps<'blockquote'> & { image: string }) => (
  <blockquote
    {...props}
    style={
      { '--container-icon': useContainerIconImage(image) } as CSSProperties
    }
  />
);

export const BlockquoteRenderer = ({
  node,
  keyPrefix,
}: BlockquoteRendererProps) => {
  const container = node.attrs?.container === true;
  const image = container ? readContainerImage(node.attrs?.icon) : null;
  const props = {
    ...(container &&
      containerAttributes(node.attrs?.icon, node.attrs?.blockBackground)),
    'data-document-block': node.attrs?.id,
    className: [
      container ? '' : defaultClasses.blockquote,
      blockBackgroundClass(node.attrs?.blockBackground),
    ].join(' '),
    children: <NodeChildrenRenderer node={node} keyPrefix={keyPrefix} />,
  };
  return image ? (
    <ImageContainer {...props} image={image} />
  ) : (
    <blockquote {...props} />
  );
};
