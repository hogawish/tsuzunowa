import { mergeAttributes, Node } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { ReactNodeViewRenderer } from '@tiptap/react';

import { EditorContext } from '@colanode/client/types';
import { FileNodeView } from '@colanode/ui/editor/views';
import {
  addFiles,
  addFileToPage,
  insertAt,
  PageClosedError,
} from '@colanode/ui/lib/add-files';

interface FileNodeOptions {
  context: EditorContext;
}

export const FileNode = Node.create<FileNodeOptions>({
  name: 'file',
  group: 'block',
  atom: true,
  defining: true,
  draggable: true,
  addAttributes() {
    return {
      id: {
        default: null,
      },
      imageAlign: { default: null },
      imageWidth: { default: null },
    };
  },
  renderHTML({ HTMLAttributes }) {
    return ['file', mergeAttributes(HTMLAttributes)];
  },
  addNodeView() {
    return ReactNodeViewRenderer(FileNodeView, {
      as: 'file',
    });
  },
  addProseMirrorPlugins() {
    const editor = this.editor;
    const options = this.options;

    if (!options.context) {
      return [];
    }

    const add = (files: File[]) =>
      void addFiles(files, async (file) => {
        if (editor.isDestroyed) throw new PageClosedError();
        const tempFile = await window.colanode.saveTempFile(file);
        if (editor.isDestroyed) throw new PageClosedError();
        await addFileToPage(
          editor,
          options.context,
          tempFile,
          insertAt(editor, editor.state.selection.$head.pos)
        );
      });

    return [
      new Plugin({
        key: new PluginKey('file-paste'),
        props: {
          handlePaste(_, event) {
            const files = Array.from(event.clipboardData?.files || []);
            if (files.length == 0) {
              return false;
            }

            add(files);

            return true;
          },
        },
      }),
      new Plugin({
        key: new PluginKey('file-drop'),
        props: {
          handleDrop(_, event) {
            const files = Array.from(event.dataTransfer?.files || []);
            if (files.length == 0) {
              return false;
            }

            add(files);

            return true;
          },
        },
      }),
    ];
  },
});
