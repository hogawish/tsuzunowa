// Added in the Tsuzunowa fork.
import type { CSSProperties } from 'react';

import { resolveColumnWidths } from '@colanode/core';

/** A column is not dragged narrower than this. */
export const MIN_COLUMN_WIDTH = 64;

/**
 * The tracks of a column layout for the widths its columns have stored, or null
 * for equal ones. Stored widths can ask for less than is readable, so each
 * track keeps a minimum, and together the minimums take half the row at most.
 */
export const columnTracks = (values: readonly unknown[]): string | null =>
  resolveColumnWidths(values)
    ?.map(
      (share, _, { length }) =>
        `minmax(min(${MIN_COLUMN_WIDTH}px, ${50 / length}%), ${share}fr)`
    )
    .join(' ') ?? null;

export const columnTracksStyle = (values: readonly unknown[]) => {
  const tracks = columnTracks(values);
  return tracks ? ({ '--column-tracks': tracks } as CSSProperties) : undefined;
};
