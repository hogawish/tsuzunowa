import { EditorNodeTypes } from '@colanode/core/lib/constants';

/**
 * What an app can work with in a body, as a number that it puts on each edit of
 * one. Raise it with a block or a form that the versions before cannot show, and
 * give that the new number below. The server then keeps an edit made by one of
 * them from changing what it could not show. An edit without a number is 0.
 */
export const BODY_FORM = 1;

/** A block whose text is one that several people can write in at once. */
export const BLOCK_TEXT_FORM = 1;
/** A block with an empty run of text, which made an editor show no page at all. */
export const EMPTY_TEXT_FORM = 1;

/** The first number of the apps that can show a kind of block. */
export const blockTypeForms: Record<string, number> = {
  ...Object.fromEntries(
    Object.values(EditorNodeTypes).map((type) => [type, 0])
  ),
  database: 0,
};
