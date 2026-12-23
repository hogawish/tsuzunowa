import { z } from 'zod/v4';

import {
  databaseViewFilterAttributesSchema,
  databaseViewSortAttributesSchema,
} from '@colanode/core/registry/nodes/database-view';

/**
 * Most rows one request may ask for. A table asks for the page in front of
 * the reader, so this only bounds a view set to show more than that.
 */
export const databaseAheadRowLimit = 100;

/**
 * Most row IDs a request may name, to keep to or to leave out. A view with
 * a longer list waits for regular sync instead.
 */
export const databaseAheadIdLimit = 5000;

/** Maximum bytes of node data in one answer. */
export const databaseAheadByteLimit = 2 * 1024 * 1024;

const rowIdsSchema = z.array(z.string()).max(databaseAheadIdLimit);

export const databaseAheadRowsSchema = z.object({
  filters: z.array(databaseViewFilterAttributesSchema).max(100),
  sorts: z.array(databaseViewSortAttributesSchema).max(20),
  /** Only these rows. */
  include: rowIdsSchema.optional(),
  /** Every row but these. */
  exclude: rowIdsSchema.optional(),
  offset: z.number().int().min(0),
  limit: z.number().int().min(1).max(databaseAheadRowLimit),
  /** The reader's language, which decides how text is ordered. */
  locale: z.string().max(64).optional(),
});

export const databaseAheadInputSchema = z.object({
  databaseId: z.string(),
  /**
   * Also hand over what the rows are drawn with: the database, what it sits
   * in, and the named view, or the first one if none is named.
   */
  definition: z.object({ viewId: z.string().optional() }).optional(),
  rows: databaseAheadRowsSchema.optional(),
});

export type DatabaseAheadRows = z.infer<typeof databaseAheadRowsSchema>;
export type DatabaseAheadInput = z.infer<typeof databaseAheadInputSchema>;

const databaseAheadNodeSchema = z.object({
  id: z.string(),
  rootId: z.string(),
  /** The revision `state` describes. */
  revision: z.string(),
  /** Every update up to that revision merged into one, base64 encoded. */
  state: z.string(),
  hasDocument: z.boolean(),
  createdAt: z.string(),
  createdBy: z.string(),
  updatedAt: z.string().nullable(),
  updatedBy: z.string().nullable(),
});

export const databaseAheadOutputSchema = z.object({
  /**
   * Whole nodes, for a device that does not hold them. A node the caller may
   * not see, or that did not fit, is left out: regular sync still has it.
   */
  nodes: z.array(databaseAheadNodeSchema),
  /** How many rows the page has, whether or not they all fit. */
  rowCount: z.number(),
  hasMore: z.boolean(),
});

export type DatabaseAheadNode = z.infer<typeof databaseAheadNodeSchema>;
export type DatabaseAheadOutput = z.infer<typeof databaseAheadOutputSchema>;
