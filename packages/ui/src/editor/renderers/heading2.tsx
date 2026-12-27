import { JSONContent } from '@tiptap/core';

import { defaultClasses } from '@colanode/ui/editor/classes';
import { NodeChildrenRenderer } from '@colanode/ui/editor/renderers/node-children';
import { blockBackgroundClass } from '@colanode/ui/lib/block-formatting';
import { readTextAlign } from '@colanode/ui/lib/image-layout';

interface Heading2RendererProps {
  node: JSONContent;
  keyPrefix: string | null;
}

export const Heading2Renderer = ({
  node,
  keyPrefix,
}: Heading2RendererProps) => {
  return (
    <h2
      data-document-block={node.attrs?.id}
      data-text-align={readTextAlign(node.attrs?.textAlign) ?? undefined}
      className={[
        defaultClasses.heading2,
        blockBackgroundClass(node.attrs?.blockBackground),
      ].join(' ')}
    >
      <NodeChildrenRenderer node={node} keyPrefix={keyPrefix} />
    </h2>
  );
};
