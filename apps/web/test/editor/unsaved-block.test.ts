import { Editor, Node } from '@tiptap/core';
import { toast } from 'sonner';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EditorCommand } from '@colanode/client/types';
import { DatabaseCommand } from '@colanode/ui/editor/commands/database';
import { DatabaseInlineCommand } from '@colanode/ui/editor/commands/database-inline';
import { FileCommand } from '@colanode/ui/editor/commands/file';
import { FolderCommand } from '@colanode/ui/editor/commands/folder';
import { PageCommand } from '@colanode/ui/editor/commands/page';
import {
  DocumentNode,
  ParagraphNode,
  TextNode,
} from '@colanode/ui/editor/extensions';

const state = vi.hoisted(() => ({ insert: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));
vi.mock('@colanode/ui/collections', () => ({
  collections: { workspace: () => ({ nodes: { insert: state.insert } }) },
}));
vi.mock('@colanode/ui/lib/files', () => ({
  openFileDialog: async () => ({
    type: 'success',
    files: [{ id: 'temp', name: 'a.txt' }],
  }),
}));

const block = (name: string) =>
  Node.create({
    name,
    group: 'block',
    atom: true,
    addAttributes: () => ({ id: {}, inline: {} }),
    renderHTML: () => ['div'],
  });
const context = {
  userId: 'user',
  documentId: 'doc',
  accountId: 'account',
  workspaceId: 'workspace',
  rootId: 'space',
};
const paragraph = (text: string) => ({
  type: 'paragraph',
  content: [{ type: 'text', text }],
});

let editor: Editor;
const run = async (command: EditorCommand) => {
  let settle!: {
    resolve: (value?: unknown) => void;
    reject: (e: Error) => void;
  };
  const promise = new Promise((resolve, reject) => {
    settle = { resolve, reject };
  });
  state.insert.mockReturnValue({ isPersisted: { promise } });
  editor = new Editor({
    extensions: [
      DocumentNode,
      ParagraphNode,
      TextNode,
      ...['page', 'folder', 'database', 'file'].map(block),
    ],
    content: { type: 'doc', content: [paragraph('Before'), paragraph('/x')] },
  });
  await command.handler({ editor, range: { from: 9, to: 11 }, context });
  return settle;
};
const blocks = () => editor.getJSON().content!.map(({ type }) => type);

afterEach(() => {
  editor.destroy();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe.each([
  ['page', PageCommand],
  ['folder', FolderCommand],
  ['database', DatabaseCommand],
  ['database', DatabaseInlineCommand],
])('a new %s in a page', (type, command) => {
  it('is taken out again when it is not saved', async () => {
    const { reject } = await run(command);
    expect(blocks()).toContain(type);
    // Someone goes on writing above it before the answer comes.
    editor.commands.insertContentAt(1, 'More. ');
    reject(new Error('Could not create it.'));
    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(
        'Could not create it.'
      )
    );
    expect(blocks()).not.toContain(type);
    expect(editor.getText()).toMatch(/More\. \s*Before/);
  });

  it('is there at once and stays when it is saved', async () => {
    const { resolve } = await run(command);
    expect(blocks()).toContain(type);
    resolve();
    await Promise.resolve();
    expect(blocks()).toContain(type);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('does not touch a page that was closed meanwhile', async () => {
    const { reject } = await run(command);
    editor.destroy();
    reject(new Error('Could not create it.'));
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
  });
});

it('says which file was not added, and why', async () => {
  vi.stubGlobal('colanode', {
    executeMutation: async () => ({
      success: false,
      error: { message: 'No space left.' },
    }),
  });
  await run(FileCommand);
  await vi.waitFor(() =>
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      '“a.txt” was not added.',
      expect.objectContaining({ description: 'No space left.' })
    )
  );
  expect(blocks()).not.toContain('file');
});
