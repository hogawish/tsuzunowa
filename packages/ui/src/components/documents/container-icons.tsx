import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { type Editor, useEditorState } from '@tiptap/react';

import { readContainerImage } from '@colanode/core';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useLiveQuery } from '@colanode/ui/hooks/use-live-query';

/** The CSS value that draws an uploaded icon, once this device has it. */
export const useContainerIconImage = (id: string): string | undefined => {
  const { accountId } = useWorkspace();
  const { data } = useLiveQuery({
    type: 'avatar.get',
    accountId,
    avatarId: id,
  });
  return data ? `url(${JSON.stringify(data.url)})` : undefined;
};

// An edit replaces only the blocks around it, so the others are not read again.
const found = new WeakMap<ProseMirrorNode, readonly string[]>();

const findImages = (node: ProseMirrorNode): readonly string[] => {
  if (node.isLeaf || node.isTextblock) return [];
  const known = found.get(node);
  if (known) return known;
  const images = new Set<string>();
  const own =
    node.type.name === 'blockquote' &&
    node.attrs.container === true &&
    readContainerImage(node.attrs.icon);
  if (own) images.add(own);
  node.forEach((child) => findImages(child).forEach((id) => images.add(id)));
  const result = [...images];
  found.set(node, result);
  return result;
};

const ContainerIconStyle = ({ id }: { id: string }) => {
  const image = useContainerIconImage(id);
  return (
    image && (
      <style>{`[data-icon-image="${id}"]{--container-icon:${image}}`}</style>
    )
  );
};

/**
 * Loads the uploaded icons of the containers in an editor. The editor draws the
 * containers itself, so the images reach them through the styles.
 */
export const ContainerIcons = ({ editor }: { editor: Editor }) => {
  const images = useEditorState({
    editor,
    selector: ({ editor }) => findImages(editor.state.doc).join(' '),
  });
  return images
    .split(' ')
    .filter(Boolean)
    .map((id) => <ContainerIconStyle key={id} id={id} />);
};
