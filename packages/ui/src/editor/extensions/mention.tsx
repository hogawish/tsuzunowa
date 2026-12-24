import type { Range } from '@tiptap/core';
import { Editor, Node } from '@tiptap/core';
import { ReactNodeViewRenderer } from '@tiptap/react';
import { Suggestion } from '@tiptap/suggestion';

import { EditorContext, User } from '@colanode/client/types';
import { generateId, IdType } from '@colanode/core';
import {
  type AtMenuItem,
  createAtMenuRenderer,
  findAtMenuInserts,
  findAtMenuMatch,
  insertAtMenuItem,
} from '@colanode/ui/editor/at-menu';
import { MentionNodeView } from '@colanode/ui/editor/views';

declare module '@tiptap/core' {
  interface Storage {
    mention: {
      isOpen: boolean;
    };
  }
}

interface MentionOptions {
  context: EditorContext | null;
}

const findUsers = async (
  query: string,
  context: EditorContext | null
): Promise<User[]> => {
  if (!context) return [];
  const { userId } = context;
  return window.colanode.executeQuery({
    type: 'user.search',
    userId,
    searchQuery: query,
    exclude: [userId],
  });
};

export const MentionExtension = Node.create<MentionOptions>({
  name: 'mention',
  group: 'inline',
  inline: true,
  selectable: false,
  atom: true,
  addAttributes() {
    return {
      id: {
        default: null,
      },
      target: {
        default: null,
      },
    };
  },
  addOptions() {
    return {
      context: {} as EditorContext,
    };
  },
  addStorage() {
    return {
      isOpen: false,
    };
  },
  addNodeView() {
    return ReactNodeViewRenderer(MentionNodeView, {
      as: 'mention',
      className: 'inline-flex',
    });
  },
  addProseMirrorPlugins() {
    return [
      Suggestion({
        editor: this.editor,
        char: '@',
        findSuggestionMatch: findAtMenuMatch,
        command: ({
          editor,
          range,
          props,
        }: {
          editor: Editor;
          range: Range;
          props: AtMenuItem;
        }) => {
          if (props.type !== 'user') {
            insertAtMenuItem(editor, range, props, this.options.context);
            return;
          }

          // increase range.to by one when the next node is of type "text"
          // and starts with a space character
          const nodeAfter = editor.view.state.selection.$to.nodeAfter;
          const overrideSpace = nodeAfter?.text?.startsWith(' ');

          if (overrideSpace) {
            range.to += 1;
          }

          editor
            .chain()
            .focus()
            .insertContentAt(range, [
              {
                type: this.name,
                attrs: {
                  id: generateId(IdType.Mention),
                  target: props.user.id,
                },
              },
              {
                type: 'text',
                text: ' ',
              },
            ])
            .run();

          window.getSelection()?.collapseToEnd();
        },
        allow: ({ state, range }) => {
          const $from = state.doc.resolve(range.from);
          const type = state.schema.nodes[this.name];
          if (!type) return false;
          return !!$from.parent.type.contentMatch.matchType(type);
        },
        items: async ({ query }: { query: string }): Promise<AtMenuItem[]> => {
          const { context } = this.options;
          const [users, inserts] = await Promise.all([
            findUsers(query, context),
            findAtMenuInserts(query, context),
          ]);
          // People come first: they are what the sign is mostly typed for.
          return [
            ...users.map((user) => ({ type: 'user' as const, user })),
            ...inserts,
          ];
        },
        render: createAtMenuRenderer((editor, isOpen) => {
          editor.storage.mention.isOpen = isOpen;
        }),
      }),
    ];
  },
});
