import type { JSONContent } from '@tiptap/core';
import type { Mark, Node, Schema } from '@tiptap/pm/model';

import { keepUnknownAttrs } from '@colanode/ui/lib/kept-attrs';

/** The nodes of the parts that this version knows, and of what is in them. */
const readParts = (schema: Schema, content: JSONContent): Node[] => {
  const type = schema.nodes[content.type ?? ''];
  const marks: Mark[] = [];
  for (const mark of content.marks ?? []) {
    try {
      marks.push(schema.markFromJSON(mark));
    } catch {
      // The text is shown without it.
    }
  }
  if (type?.isText)
    return content.text ? [schema.text(content.text, marks)] : [];
  const children = (content.content ?? []).flatMap((child) =>
    readParts(schema, child)
  );
  if (!type) return children;
  try {
    return [type.create(content.attrs, children, marks)];
  } catch {
    return children;
  }
};

/**
 * Makes the document that an editor shows. Given a body with anything it does
 * not know, such as a block of a newer version, an editor would show an empty
 * page instead, and with the next save delete all that is missing there. Such a
 * body comes back as not readable: what is shown is only a part of it, and must
 * not be saved.
 */
export const readBody = (
  schema: Schema,
  content: JSONContent
): { doc: Node; readable: boolean } => {
  try {
    return {
      doc: schema.nodeFromJSON(keepUnknownAttrs(schema, content)),
      readable: true,
    };
  } catch {
    const parts = (content.content ?? []).flatMap((child) =>
      readParts(schema, child)
    );
    return {
      doc: schema.topNodeType.create(
        null,
        parts.length > 0 ? parts : schema.nodes.paragraph!.create()
      ),
      readable: false,
    };
  }
};

/** The ids of the blocks in a document. */
export const blockIds = (doc: Node): string[] => {
  const ids: string[] = [];
  doc.descendants((node) => {
    if (node.isBlock && typeof node.attrs.id === 'string')
      ids.push(node.attrs.id);
  });
  return ids;
};
