import type { CSSProperties } from 'react';

/** The width the editor gives a cell, from the same attribute and limits. */
export const tableCellWidth = (colwidth: unknown): CSSProperties => {
  const [width] = Array.isArray(colwidth) ? (colwidth as unknown[]) : [];
  return {
    width: typeof width === 'number' && width > 0 ? width : 100,
    minWidth: 100,
    maxWidth: 500,
  };
};
