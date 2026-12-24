import { Extension } from '@tiptap/core';
import { PluginKey } from '@tiptap/pm/state';
import { Suggestion } from '@tiptap/suggestion';

import { EditorContext } from '@colanode/client/types';
import {
  type AtMenuInsert,
  createAtMenuRenderer,
  findAtMenuInserts,
  findAtMenuMatch,
  insertAtMenuItem,
} from '@colanode/ui/editor/at-menu';

interface AtMenuOptions {
  // Without a context only dates are offered.
  context: EditorContext | null;
}

// The @ menu of a page body. A message has its own, which also offers people.
export const AtMenuExtension = Extension.create<AtMenuOptions>({
  name: 'atMenu',
  addOptions() {
    return { context: null };
  },
  addProseMirrorPlugins() {
    const { context } = this.options;
    return [
      Suggestion<AtMenuInsert, AtMenuInsert>({
        // The / menu holds the default key.
        pluginKey: new PluginKey('atMenu'),
        editor: this.editor,
        char: '@',
        findSuggestionMatch: findAtMenuMatch,
        allow: ({ state, range }) =>
          !state.doc.resolve(range.from).parent.type.spec.code,
        items: ({ query }) => findAtMenuInserts(query, context),
        command: ({ editor, range, props }) =>
          insertAtMenuItem(editor, range, props, context),
        render: createAtMenuRenderer(),
      }),
    ];
  },
});
