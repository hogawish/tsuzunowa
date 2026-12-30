import { Code } from '@tiptap/extension-code';

import { defaultClasses } from '@colanode/ui/editor/classes';

/**
 * The marks that inline code does not stand together with. Colors are not
 * among them, as in Notion. The code mark is in the group itself, so that a
 * schema without the others can still name it.
 */
export const notInCode = 'notInCode';

export const CodeMark = Code.extend({
  group: notInCode,
  excludes: notInCode,
}).configure({
  HTMLAttributes: {
    class: defaultClasses.code,
  },
});
