import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { Editor, type JSONContent } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import { TextSelection } from '@tiptap/pm/state';
import { EditorContent, useEditor } from '@tiptap/react';
import { afterEach, expect, it, vi } from 'vitest';

import {
  buildEditorContent,
  mapContentsToBlocks,
} from '@colanode/client/lib/editor';
import { Metadata } from '@colanode/client/types';
import { richTextContentSchema } from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { collections } from '@colanode/ui/collections';
import {
  buildMetadataKey,
  createMetadataCollection,
} from '@colanode/ui/collections/metadata';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';
import { IdExtension } from '@colanode/ui/editor/extensions/id';
import { ToggleNode } from '@colanode/ui/editor/extensions/toggle';
import { ToggleRenderer } from '@colanode/ui/editor/renderers/toggle';
import { convertBlock } from '@colanode/ui/lib/block-formatting';
import { revealEditorToggles } from '@colanode/ui/lib/block-links';

vi.mock('@colanode/ui/collections', () => ({
  collections: {},
}));

const toggle = {
  type: 'toggle',
  attrs: { id: 'toggle' },
  content: [
    {
      type: 'paragraph',
      attrs: { id: 'summary' },
      content: [{ type: 'text', text: 'Summary' }],
    },
    {
      type: 'paragraph',
      attrs: { id: 'body' },
      content: [{ type: 'text', text: 'Nested content' }],
    },
  ],
};

const EditableToggle = ({
  onUpdate,
  headingLevel,
  onEditor,
  content = [{ ...toggle, attrs: { ...toggle.attrs, headingLevel } }],
}: {
  onUpdate: () => void;
  headingLevel?: number;
  onEditor?: (editor: Editor) => void;
  content?: JSONContent[];
}) => {
  const editor = useEditor({
    extensions: [Document, Paragraph, Text, IdExtension, ToggleNode],
    content: { type: 'doc', content },
    onUpdate,
    onCreate: ({ editor }) => onEditor?.(editor),
  });

  return <EditorContent editor={editor} />;
};

it('restyles an existing toggle without changing the summary or body IDs and round-trips through the CRDT', () => {
  const editor = new Editor({
    extensions: [Document, Paragraph, Text, IdExtension, ToggleNode],
    content: { type: 'doc', content: [toggle] },
  });
  try {
    expect(editor.state.doc.firstChild?.attrs.headingLevel).toBeNull();
    editor.commands.setTextSelection(3);
    expect(editor.commands.setToggle(1)).toBe(true);
    expect(editor.state.doc.firstChild?.attrs.headingLevel).toBe(1);
    expect(convertBlock(editor, 'toggle', 'toggle-heading-3')).toBe(true);
    const doc = new YDoc();
    doc.update(richTextContentSchema, {
      type: 'rich_text',
      blocks: mapContentsToBlocks('page', editor.getJSON().content!, new Map()),
    });
    const saved = richTextContentSchema.parse(
      new YDoc(doc.getEncodedState()).getObject()
    );
    expect(saved.blocks.toggle?.attrs?.headingLevel).toBe(3);
    expect(saved.blocks.summary?.parentId).toBe('toggle');
    expect(saved.blocks.body?.parentId).toBe('toggle');
    const reopened = buildEditorContent('page', saved);
    const LegacyToggle = ToggleNode.extend({ addAttributes: () => ({}) });
    const legacy = new Editor({
      extensions: [Document, Paragraph, Text, IdExtension, LegacyToggle],
      content: reopened,
      enableContentCheck: true,
    });
    try {
      expect(legacy.state.doc.firstChild?.type.name).toBe('toggle');
      expect(legacy.state.doc.firstChild?.childCount).toBe(2);
      expect(legacy.state.doc.firstChild?.textContent).toBe(
        'SummaryNested content'
      );
    } finally {
      legacy.destroy();
    }
    editor.commands.setContent(reopened);
    expect(editor.state.doc.firstChild?.textContent).toBe(
      'SummaryNested content'
    );
    expect(convertBlock(editor, 'toggle', 'toggle')).toBe(true);
    expect(editor.state.doc.firstChild?.attrs.headingLevel).toBeNull();
    expect(editor.state.doc.firstChild?.childCount).toBe(2);
  } finally {
    editor.destroy();
  }
});

it('creates each heading from a paragraph and keeps ordinary text in its body', () => {
  for (const level of [1, 2, 3] as const) {
    const editor = new Editor({
      extensions: [Document, Paragraph, Text, IdExtension, ToggleNode],
      content: {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            attrs: { id: 'first' },
            content: [{ type: 'text', text: 'Title' }],
          },
        ],
      },
    });
    try {
      editor.commands.setTextSelection(2);
      expect(editor.commands.setToggle(level)).toBe(true);
      const node = editor.state.doc.firstChild!;
      expect(node.type.name).toBe('toggle');
      expect(node.attrs.headingLevel).toBe(level);
      expect(node.firstChild?.type.name).toBe('paragraph');
      expect(node.firstChild?.attrs.id).toBe('first');
      editor.commands.setTextSelection(7);
      editor.commands.keyboardShortcut('Enter');
      expect(editor.state.doc.firstChild?.childCount).toBe(2);
      expect(editor.state.doc.firstChild?.lastChild?.type.name).toBe(
        'paragraph'
      );
    } finally {
      editor.destroy();
    }
  }
});

const withPreferences = () => {
  const saved = new Map<string, Metadata>();
  const subscribers = new Set<(event: unknown) => void>();
  const publish = (event: unknown) =>
    subscribers.forEach((subscriber) => subscriber(event));
  const executeMutation = vi.fn(
    async (input: {
      type: string;
      namespace: string;
      key: string;
      value?: string;
    }) => {
      const key = buildMetadataKey(input.namespace, input.key);
      if (input.type === 'metadata.update' && input.value !== undefined) {
        const metadata = {
          namespace: input.namespace,
          key: input.key,
          value: input.value,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: null,
        };
        saved.set(key, metadata);
        publish({ type: 'metadata.updated', metadata });
      } else if (input.type === 'metadata.delete') {
        const metadata = saved.get(key);
        if (metadata) {
          saved.delete(key);
          publish({ type: 'metadata.deleted', metadata });
        }
      } else {
        throw new Error(`Unexpected mutation ${input.type}`);
      }
      return { success: true };
    }
  );

  vi.stubGlobal('colanode', {
    executeQuery: async () => [...saved.values()],
    executeMutation,
  });
  vi.stubGlobal('eventBus', {
    subscribe: (subscriber: (event: unknown) => void) => {
      subscribers.add(subscriber);
      return subscriber;
    },
    unsubscribe: (subscriber: (event: unknown) => void) =>
      subscribers.delete(subscriber),
  });

  const reloadPreferences = async () => {
    subscribers.clear();
    Object.defineProperty(collections, 'metadata', {
      value: createMetadataCollection(),
      configurable: true,
    });
    await collections.metadata.preload();
  };
  const asUser = (userId: string, children: React.ReactNode) => (
    <WorkspaceContext.Provider
      value={{ userId } as React.ContextType<typeof WorkspaceContext>}
    >
      {children}
    </WorkspaceContext.Provider>
  );

  return { saved, reloadPreferences, asUser };
};

afterEach(() => {
  delete (document.documentElement as { onbeforematch?: unknown })
    .onbeforematch;
});

it('restores a personal toggle preference in both modes without changing the document', async () => {
  const { saved, reloadPreferences, asUser } = withPreferences();
  await reloadPreferences();
  const onUpdate = vi.fn();
  const editor = render(
    asUser('reader-a', <EditableToggle onUpdate={onUpdate} />)
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Expand' }));
  await screen.findByRole('button', { name: 'Collapse' });
  expect(saved.get('reader-a.toggle-open.toggle')?.value).toEqual('true');
  expect(onUpdate).not.toHaveBeenCalled();
  editor.unmount();

  await reloadPreferences();
  const view = render(
    asUser(
      'reader-a',
      <ToggleRenderer
        node={{ ...toggle, attrs: { ...toggle.attrs, headingLevel: 2 } }}
        keyPrefix={null}
      />
    )
  );
  const details = screen.getByText('Summary').closest('details')!;
  expect(
    details.querySelector('[role="heading"][aria-level="2"]')?.textContent
  ).toBe('Summary');
  await waitFor(() => expect(details.open).toBe(true));

  view.rerender(
    asUser('reader-b', <ToggleRenderer node={toggle} keyPrefix={null} />)
  );
  await waitFor(() => expect(details.open).toBe(false));
  fireEvent.click(screen.getByText('Summary'));
  await waitFor(() =>
    expect(saved.get('reader-b.toggle-open.toggle')?.value).toBe('true')
  );
  view.unmount();

  await reloadPreferences();
  const reopened = render(
    asUser('reader-b', <EditableToggle onUpdate={onUpdate} headingLevel={2} />)
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Collapse' }));
  await screen.findByRole('button', { name: 'Expand' });
  await waitFor(() =>
    expect(saved.has('reader-b.toggle-open.toggle')).toBe(false)
  );
  expect((await screen.findByRole('heading', { level: 2 })).textContent).toBe(
    'Summary'
  );
  act(() => revealEditorToggles(screen.getByText('Nested content')));
  await screen.findByRole('button', { name: 'Collapse' });
  await waitFor(() =>
    expect(saved.get('reader-b.toggle-open.toggle')?.value).toBe('true')
  );
  expect(saved.get('reader-a.toggle-open.toggle')?.value).toBe('true');
  expect(onUpdate).not.toHaveBeenCalled();
  reopened.unmount();
});

it('keeps a toggle closed that was closed when open was the default', async () => {
  const { saved, reloadPreferences, asUser } = withPreferences();
  saved.set('reader.toggle-open.toggle', {
    namespace: 'reader',
    key: 'toggle-open.toggle',
    value: 'false',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: null,
  });
  await reloadPreferences();
  render(asUser('reader', <EditableToggle onUpdate={() => {}} />));
  fireEvent.click(await screen.findByRole('button', { name: 'Expand' }));
  await screen.findByRole('button', { name: 'Collapse' });
  expect(saved.get('reader.toggle-open.toggle')?.value).toBe('true');
});

it.each([
  ['the command', (editor: Editor) => editor.commands.setToggle()],
  [
    'the block menu',
    (editor: Editor) => convertBlock(editor, 'line', 'toggle-heading-1'),
  ],
])('opens a toggle made with %s, for its author only', async (_, make) => {
  const { saved, reloadPreferences, asUser } = withPreferences();
  await reloadPreferences();
  let editor: Editor | undefined;
  const line = {
    type: 'paragraph',
    attrs: { id: 'line' },
    content: [{ type: 'text', text: 'New' }],
  };
  const author = render(
    asUser(
      'author',
      <EditableToggle
        onUpdate={() => {}}
        onEditor={(created) => (editor = created)}
        content={[toggle, line]}
      />
    )
  );
  await screen.findByRole('button', { name: 'Expand' });
  act(() => {
    editor!.commands.setTextSelection(editor!.state.doc.content.size - 1);
    expect(make(editor!)).toBe(true);
  });
  // The one that was there stays closed.
  await screen.findByRole('button', { name: 'Collapse' });
  expect(screen.getAllByRole('button', { name: 'Expand' })).toHaveLength(1);
  const id = editor!.state.doc.lastChild!.attrs.id;
  expect([...saved.keys()]).toEqual([`author.toggle-open.${id}`]);
  const content = editor!.getJSON().content!;
  author.unmount();

  render(
    asUser('reader', <EditableToggle onUpdate={() => {}} content={content} />)
  );
  await waitFor(() =>
    expect(screen.getAllByRole('button', { name: 'Expand' })).toHaveLength(2)
  );
});

it('moves the caret past the body of a closed toggle', async () => {
  const { reloadPreferences, asUser } = withPreferences();
  await reloadPreferences();
  let editor: Editor | undefined;
  render(
    asUser(
      'reader',
      <EditableToggle
        onUpdate={() => {}}
        onEditor={(created) => (editor = created)}
        content={[
          toggle,
          {
            type: 'paragraph',
            attrs: { id: 'after' },
            content: [{ type: 'text', text: 'After' }],
          },
        ]}
      />
    )
  );
  await screen.findByRole('button', { name: 'Expand' });
  const at = () => {
    const { $from } = editor!.state.selection;
    return `${$from.parent.textContent}@${$from.parentOffset}`;
  };
  const put = (pos: number) =>
    act(() => {
      const { state, view } = editor!;
      view.dispatch(
        state.tr.setSelection(TextSelection.create(state.doc, pos))
      );
    });
  // The browser puts the caret into the body after the key.
  const arrow = (key: string, from: number, to: number) => {
    put(from);
    fireEvent.keyDown(editor!.view.dom, { key });
    put(to);
    fireEvent.keyDown(editor!.view.dom, { key: 'Shift' });
  };
  const body = 'Summary'.length + 4;
  const after = editor!.state.doc.firstChild!.nodeSize + 1;
  arrow('ArrowRight', body - 2, body);
  expect(at()).toBe('After@0');
  arrow('ArrowLeft', after, body + 'Nested content'.length);
  expect(at()).toBe('Summary@7');

  // A click in a database drops its selection for a caret in the text before.
  // jsdom has no layout to find a position from.
  vi.spyOn(editor!.view, 'posAtCoords').mockReturnValue(null);
  fireEvent.mouseDown(editor!.view.dom);
  act(() => void editor!.commands.setNodeSelection(after - 1));
  put(body + 'Nested content'.length);
  expect(at()).toBe('Summary@7');

  fireEvent.click(screen.getByRole('button', { name: 'Expand' }));
  await screen.findByRole('button', { name: 'Collapse' });
  arrow('ArrowRight', body - 2, body);
  expect(at()).toBe('Nested content@0');
});

it('lets the browser find text in a closed toggle, and opens it there', async () => {
  // jsdom has no find in page. A browser that has says so with this property.
  Object.assign(document.documentElement, { onbeforematch: null });
  const { saved, reloadPreferences, asUser } = withPreferences();
  await reloadPreferences();
  const onUpdate = vi.fn();
  render(
    asUser(
      'reader',
      <EditableToggle
        onUpdate={onUpdate}
        content={[
          {
            ...toggle,
            attrs: { id: 'outer' },
            content: [
              { type: 'paragraph', attrs: { id: 'top' } },
              { ...toggle, attrs: { id: 'inner' } },
            ],
          },
        ]}
      />
    )
  );
  await waitFor(() =>
    expect(screen.getAllByRole('button', { name: 'Expand' })).toHaveLength(2)
  );
  const body = screen.getByText('Nested content');
  await waitFor(() =>
    expect(body.closest('p')?.getAttribute('hidden')).toBe('until-found')
  );
  expect(screen.getByText('Summary').closest('p')).not.toHaveAttribute(
    'hidden'
  );

  act(() => {
    body.dispatchEvent(new Event('beforematch', { bubbles: true }));
  });
  expect(screen.queryByRole('button', { name: 'Expand' })).toBeNull();
  expect(document.querySelector('[hidden]')).toBeNull();
  await waitFor(() => expect(saved.size).toBe(2));
  expect(onUpdate).not.toHaveBeenCalled();
});
