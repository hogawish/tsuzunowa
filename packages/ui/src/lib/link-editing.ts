import { Editor, getMarkRange } from '@tiptap/core';
import type { Mark } from '@tiptap/pm/model';
import { TextSelection } from '@tiptap/pm/state';

export const getLinkTextTarget = (editor: Editor) => {
  const { selection, schema, doc } = editor.state;
  const { $from, $to } = selection;
  const type = schema.marks.link;
  if (!type || !$from.sameParent($to)) return null;

  const range = getMarkRange($from, type);
  if (!range || selection.from < range.from || selection.to > range.to)
    return null;

  let commonMarks: Mark[] | undefined;
  let textOnly = true;
  doc.nodesBetween(range.from, range.to, (node) => {
    if (node.isInline && !node.isText) textOnly = false;
    if (!node.isText) return;
    commonMarks = commonMarks
      ? commonMarks.filter((mark) => mark.isInSet(node.marks))
      : [...node.marks];
  });
  const link = commonMarks?.find((mark) => mark.type === type);
  if (!textOnly || !link || typeof link.attrs.href !== 'string') return null;

  return {
    ...range,
    blockId: $from.parent.attrs.id as string | undefined,
    href: link.attrs.href as string,
    text: doc.textBetween(range.from, range.to),
    marks: commonMarks!,
  };
};

// A label edit applies to one existing link within a single text block. The
// current href and label must still match the values displayed in the form.
export const changeLinkText = (
  editor: Editor,
  expected: Pick<
    NonNullable<ReturnType<typeof getLinkTextTarget>>,
    'from' | 'to' | 'blockId' | 'href' | 'text'
  >,
  label: string
): boolean => {
  if (!editor.isEditable || !label.trim() || /[\r\n]/.test(label)) return false;
  const target = getLinkTextTarget(editor);
  if (
    !target ||
    target.from !== expected.from ||
    target.to !== expected.to ||
    target.blockId !== expected.blockId ||
    target.href !== expected.href ||
    target.text !== expected.text
  )
    return false;
  if (label === target.text) return true;

  const tr = editor.state.tr.replaceWith(
    target.from,
    target.to,
    editor.schema.text(label, target.marks)
  );
  tr.setSelection(TextSelection.create(tr.doc, target.from + label.length));
  editor.view.dispatch(tr);
  return true;
};
