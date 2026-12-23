import { JSONContent } from '@tiptap/core';

import { defaultClasses } from '@colanode/ui/editor/classes';
import { NodeChildrenRenderer } from '@colanode/ui/editor/renderers/node-children';
import { blockBackgroundClass } from '@colanode/ui/lib/block-formatting';
import { containerAttributes } from '@colanode/ui/lib/container';

interface BlockquoteRendererProps {
  node: JSONContent;
  keyPrefix: string | null;
}

export const BlockquoteRenderer = ({
  node,
  keyPrefix,
}: BlockquoteRendererProps) => {
  return (
    <blockquote
      {...(node.attrs?.container === true
        ? containerAttributes(node.attrs.icon, node.attrs.blockBackground)
        : {})}
      data-document-block={node.attrs?.id}
      className={[
        node.attrs?.container === true ? '' : defaultClasses.blockquote,
        blockBackgroundClass(node.attrs?.blockBackground),
      ].join(' ')}
    >
      <NodeChildrenRenderer node={node} keyPrefix={keyPrefix} />
    </blockquote>
  );
};
