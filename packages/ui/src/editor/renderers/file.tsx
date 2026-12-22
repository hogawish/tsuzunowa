import { JSONContent } from '@tiptap/core';
import { useContext } from 'react';

import { FileBlock } from '@colanode/ui/components/files/file-block';
import {
  SharedFileBlock,
  SharedFilesContext,
} from '@colanode/ui/components/pages/shared-file';
import { readImageLayout } from '@colanode/ui/lib/image-layout';

interface FileRendererProps {
  node: JSONContent;
  keyPrefix: string | null;
}

export const FileRenderer = ({ node }: FileRendererProps) => {
  const id = node.attrs?.id;
  const files = useContext(SharedFilesContext);
  if (!id) {
    return null;
  }

  const imageLayout = readImageLayout(node.attrs);
  if (files) {
    const file = files.get(id);
    return file ? (
      <SharedFileBlock key={file.id} file={file} imageLayout={imageLayout} />
    ) : null;
  }
  return <FileBlock id={id} imageLayout={imageLayout} />;
};
