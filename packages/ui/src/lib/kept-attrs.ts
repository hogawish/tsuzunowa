import type { JSONContent } from '@tiptap/core';
import type { MarkType, NodeType, Schema } from '@tiptap/pm/model';

import { KEPT_ATTRS } from '@colanode/client/lib';

type Attributes = Record<string, unknown>;

export const isKept = (value: unknown): value is Attributes =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  Object.keys(value).length > 0;

const separate = (type: NodeType | MarkType, attrs: Attributes) => {
  const known: Attributes = {};
  const kept: Attributes = {};
  for (const [name, value] of Object.entries(attrs)) {
    const isKnown =
      name !== KEPT_ATTRS && Object.hasOwn(type.spec.attrs ?? {}, name);
    // The id is what a block is found by, and never a part of its look.
    (isKnown || name === 'id' ? known : kept)[name] = value;
  }
  return isKept(kept) ? { ...known, [KEPT_ATTRS]: kept } : known;
};

/**
 * An editor drops the attributes it does not know, such as a format of a newer
 * version, and the next save would delete them. Here they are put together in
 * one that it does know. `mapContentsToBlocks` puts them back in their place.
 */
export const keepUnknownAttrs = (
  schema: Schema,
  content: JSONContent
): JSONContent => {
  const type = schema.nodes[content.type ?? ''];
  // The text of an editor has no attributes, so there is no place for them.
  if (type?.isText && isKept(content.attrs))
    throw new RangeError('Unknown attributes on text');
  return {
    ...content,
    ...(type &&
      !type.isText &&
      content.attrs && { attrs: separate(type, content.attrs) }),
    ...(content.marks && {
      marks: content.marks.map((mark) => {
        const markType = schema.marks[mark.type];
        return markType && mark.attrs
          ? { ...mark, attrs: separate(markType, mark.attrs) }
          : mark;
      }),
    }),
    ...(content.content && {
      content: content.content.map((child) => keepUnknownAttrs(schema, child)),
    }),
  };
};

/** Those of two blocks that become one. */
export const joinKeptAttrs = (first: unknown, second: unknown) =>
  isKept(first) && isKept(second)
    ? { ...first, ...second }
    : isKept(second)
      ? second
      : (first ?? null);

const attribute = 'data-kept-attrs';

export const writeKeptAttrs = (value: unknown) =>
  isKept(value) ? { [attribute]: JSON.stringify(value) } : {};

export const readKeptAttrs = (element: Element): Attributes | null => {
  try {
    const value: unknown = JSON.parse(element.getAttribute(attribute) ?? '');
    return isKept(value) ? value : null;
  } catch {
    return null;
  }
};
