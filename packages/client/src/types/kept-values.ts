import type { FieldValue } from '@colanode/core';

/** The place of a title. Any other place is the ID of a column. */
export const TITLE_PLACE = 'name';

/** The value of a column, the text of a title, or null for an empty one. */
export type PlaceValue = FieldValue | string | null;

/**
 * What the person entered in one place without a connection, and what gave way
 * to the value somebody else saved there meanwhile. It is on this device only,
 * until the person has chosen one of the two.
 */
export type KeptValue = {
  nodeId: string;
  place: string;
  /** What was there when they began. */
  base: PlaceValue;
  mine: PlaceValue;
  createdAt: string;
};
