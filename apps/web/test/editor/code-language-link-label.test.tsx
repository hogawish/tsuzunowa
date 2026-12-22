import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { Bold } from '@tiptap/extension-bold';
import { Document } from '@tiptap/extension-document';
import { Paragraph } from '@tiptap/extension-paragraph';
import { Text } from '@tiptap/extension-text';
import { EditorContent, useEditor } from '@tiptap/react';
import { expect, it, vi } from 'vitest';

import {
  buildEditorContent,
  mapContentsToBlocks,
} from '@colanode/client/lib/editor';
import { richTextContentSchema } from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { CodeBlockNode } from '@colanode/ui/editor/extensions/code-block';
import { IdExtension } from '@colanode/ui/editor/extensions/id';
import { LinkMark } from '@colanode/ui/editor/extensions/link';
import {
  changeLinkText,
  getLinkTextTarget,
} from '@colanode/ui/lib/link-editing';

vi.mock('@colanode/ui/collections', () => ({ collections: {} }));
vi.mock('@colanode/ui/editor/mermaid-block', () => ({
  MermaidBlock: ({ children }: { children: React.ReactNode }) => children,
}));

const code = {
  type: 'codeBlock',
  attrs: { id: 'code', language: 'plaintext' },
  content: [{ type: 'text', text: 'const x = 1;' }],
};
const CodeExample = ({ onEditor }: { onEditor: (editor: Editor) => void }) => {
  const editor = useEditor({
    extensions: [Document, Paragraph, Text, IdExtension, CodeBlockNode],
    content: { type: 'doc', content: [code] },
    onCreate: ({ editor }) => onEditor(editor),
  });
  return <EditorContent editor={editor} />;
};

it('changes a code block language from the actual searchable node-view menu and saves it', async () => {
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: vi.fn(),
  });
  let instance: Editor | undefined;
  render(
    <CodeExample
      onEditor={(editor) => {
        instance = editor;
      }}
    />
  );
  const trigger = await screen.findByRole('button', { name: 'Code language' });
  expect(trigger).toHaveTextContent('Plain Text');
  await act(async () => fireEvent.click(trigger));
  const search = await screen.findByPlaceholderText('Search language...');
  fireEvent.change(search, { target: { value: 'Python' } });
  const choice = await screen.findByRole('option', {
    name: 'Python',
    exact: true,
  });
  await act(async () => fireEvent.click(choice));
  await waitFor(() => expect(trigger).toHaveTextContent('Python'));
  expect(instance!.state.doc.firstChild?.attrs.language).toBe('python');
  expect(instance!.state.doc.firstChild?.textContent).toBe('const x = 1;');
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
  expect(reopened.content?.[0]?.attrs?.language).toBe('python');
});

const url = 'https://storage.example.test/file?version=3';
const newLinkEditor = () =>
  new Editor({
    extensions: [Document, Paragraph, Text, IdExtension, Bold, LinkMark],
    content: {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          attrs: { id: 'first' },
          content: [
            { type: 'text', text: 'Before ' },
            {
              type: 'text',
              text: 'Source file',
              marks: [
                { type: 'link', attrs: { href: url, target: '_blank' } },
                { type: 'bold' },
              ],
            },
            { type: 'text', text: ' after' },
          ],
        },
        {
          type: 'paragraph',
          attrs: { id: 'second' },
          content: [{ type: 'text', text: 'Second' }],
        },
      ],
    },
  });

it('changes only the label of a selected external link and preserves its exact destination', () => {
  const editor = newLinkEditor();
  try {
    editor.commands.setTextSelection({ from: 9, to: 13 });
    const target = getLinkTextTarget(editor)!;
    expect(target.text).toBe('Source file');
    expect(target.href).toBe(url);
    expect(changeLinkText(editor, target, 'Reference image')).toBe(true);
    expect(editor.state.doc.firstChild?.textContent).toBe(
      'Before Reference image after'
    );
    const link = editor.state.doc.firstChild!.child(1);
    expect(link.marks.find((mark) => mark.type.name === 'link')?.attrs).toEqual(
      expect.objectContaining({ href: url, target: '_blank' })
    );
    expect(link.marks.some((mark) => mark.type.name === 'bold')).toBe(true);
    expect(editor.state.doc.lastChild?.textContent).toBe('Second');
  } finally {
    editor.destroy();
  }
});

it('refuses to edit an ambiguous multi-block or changed link selection', () => {
  const editor = newLinkEditor();
  try {
    editor.commands.setTextSelection({
      from: 9,
      to: editor.state.doc.content.size - 1,
    });
    expect(getLinkTextTarget(editor)).toBeNull();
    editor.commands.setTextSelection({ from: 9, to: 13 });
    const saved = getLinkTextTarget(editor)!;
    expect(
      changeLinkText(
        editor,
        { ...saved, href: 'https://different.example' },
        'Other'
      )
    ).toBe(false);
    expect(changeLinkText(editor, saved, '')).toBe(false);
    expect(
      changeLinkText(editor, { ...saved, blockId: 'second' }, 'Wrong link')
    ).toBe(false);
    expect(editor.state.doc.firstChild?.textContent).toBe(
      'Before Source file after'
    );
  } finally {
    editor.destroy();
  }
});
