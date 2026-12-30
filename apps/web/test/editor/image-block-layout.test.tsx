import { act, render, screen, waitFor } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { Document } from '@tiptap/extension-document';
import { Paragraph } from '@tiptap/extension-paragraph';
import { Text } from '@tiptap/extension-text';
import { NodeSelection } from '@tiptap/pm/state';
import { EditorContent, useEditor } from '@tiptap/react';
import { expect, it, vi } from 'vitest';

import {
  buildEditorContent,
  mapContentsToBlocks,
} from '@colanode/client/lib/editor';
import { richTextContentSchema } from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { FileNode } from '@colanode/ui/editor/extensions/file';
import { alignBlock } from '@colanode/ui/lib/block-align';

vi.mock('@colanode/ui/hooks/use-metadata', () => ({
  useMetadata: () => [true, vi.fn()],
}));
vi.mock('@colanode/ui/editor/views', async () => {
  const { FileNodeView } = await import('@colanode/ui/editor/views/file');
  return { FileNodeView };
});
vi.mock('@tanstack/react-db', () => ({
  eq: vi.fn(),
  useLiveQuery: (_query: unknown, deps: string[]) => ({
    data: {
      type: 'file',
      id: deps[1],
      name: deps[1] + '.png',
      subtype: 'image',
      mimeType: 'image/png',
    },
    isLoading: false,
  }),
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({ userId: 'user', collections: { nodes: {} } }),
}));
vi.mock('@colanode/ui/components/files/file-preview', () => ({
  FilePreview: ({ file }: { file: { name: string } }) => (
    <img alt={file.name} src="/fixture.png" />
  ),
}));
vi.mock('@colanode/ui/components/ui/link', () => ({
  Link: ({
    children,
    className,
    'data-export-image-id': id,
  }: {
    children: React.ReactNode;
    className?: string;
    'data-export-image-id'?: string;
  }) => (
    <a className={className} data-export-image-id={id}>
      {children}
    </a>
  ),
}));

const Example = ({
  onEditor,
  editable = true,
}: {
  onEditor: (editor: Editor) => void;
  editable?: boolean;
}) => {
  const editor = useEditor({
    extensions: [Document, Paragraph, Text, FileNode],
    content: {
      type: 'doc',
      content: [
        {
          type: 'file',
          attrs: { id: 'one', imageWidth: '240px', imageAlign: 'left' },
        },
        {
          type: 'file',
          attrs: { id: 'two', imageWidth: '50%', imageAlign: 'center' },
        },
      ],
    },
    editable,
    onCreate: ({ editor }) => onEditor(editor),
  });
  return <EditorContent editor={editor} />;
};

it('changes one actual image alignment without altering another image, and persists both widths and positions', async () => {
  let instance: Editor | undefined;
  render(
    <Example
      onEditor={(editor) => {
        instance = editor;
      }}
    />
  );
  await screen.findByAltText('one.png');
  act(() => {
    const { state, view } = instance!;
    view.focus();
    view.dispatch(state.tr.setSelection(NodeSelection.create(state.doc, 0)));
  });
  // The block menu holds the choice; nothing lies over a selected image.
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.getByAltText('one.png').parentElement?.style.width).toBe(
    '240px'
  );
  act(() => void alignBlock(instance!, 'one', 'right'));
  await waitFor(() =>
    expect(instance?.state.doc.firstChild?.attrs.imageAlign).toBe('right')
  );
  expect(instance?.state.selection).toBeInstanceOf(NodeSelection);
  expect(instance?.state.doc.lastChild?.attrs.imageAlign).toBe('center');
  expect(screen.getByAltText('one.png').parentElement?.style.marginLeft).toBe(
    'auto'
  );
  const doc = new YDoc();
  doc.update(richTextContentSchema, {
    type: 'rich_text',
    blocks: mapContentsToBlocks(
      'page',
      instance!.getJSON().content!,
      new Map()
    ),
  });
  const reopened = buildEditorContent(
    'page',
    richTextContentSchema.parse(new YDoc(doc.getEncodedState()).getObject())
  );
  expect(reopened.content?.map((node) => node.attrs)).toEqual([
    expect.objectContaining({
      id: 'one',
      imageWidth: '240px',
      imageAlign: 'right',
    }),
    expect.objectContaining({
      id: 'two',
      imageWidth: '50%',
      imageAlign: 'center',
    }),
  ]);
});

it('displays the saved layout in a read-only editor', async () => {
  render(<Example editable={false} onEditor={() => {}} />);
  const image = await screen.findByAltText('two.png');
  expect(image.parentElement?.style.width).toBe('50%');
});
