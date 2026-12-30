import { z } from 'zod/v4';

import { convertibleFieldTypes } from '../registry/nodes/field';

const id = z.string().regex(/^[a-z0-9]{28}$/);

/** Which column to change, and to what. */
export const fieldChangeInputSchema = z.strictObject({
  databaseId: id,
  fieldId: id,
  type: z.enum(convertibleFieldTypes),
  /** The clock to read a time of day on, where the text names none. */
  zone: z.string().max(100).optional(),
});
export type FieldChangeInput = z.infer<typeof fieldChangeInputSchema>;

export const fieldChangePreviewSchema = z.object({
  total: z.number(),
  empty: z.number(),
  converted: z.number(),
  unconverted: z.number(),
  /** A few of the values that stay as they are. */
  samples: z.array(z.object({ name: z.string(), text: z.string() })),
  options: z.object({ added: z.number(), total: z.number(), max: z.number() }),
  views: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      lost: z.array(z.enum(['filter', 'group', 'calendar', 'timeline'])),
    })
  ),
  /** Columns that work something out from this one and could not any more. */
  rollups: z.array(z.string()),
  /** The formulas that use this column, and in how many rows they change. */
  formulas: z
    .array(
      z.object({
        name: z.string(),
        /** Rows that get an error. */
        errors: z.number(),
        /** Rows that get another result. */
        changed: z.number(),
        /** It uses a rollup that can no longer add the column up. */
        stops: z.boolean(),
      })
    )
    .default([]),
  /** A Notion sync writes this database, and a change of type stops it. */
  notionSync: z.boolean(),
});
export type FieldChangePreview = z.infer<typeof fieldChangePreviewSchema>;

export const fieldChangeStatusSchema = z.object({
  /** `none` when nothing was started, or it is too long ago to tell. */
  phase: z.enum(['none', 'running', 'done', 'failed', 'cancelled']),
  fieldId: z.string().optional(),
  type: z.enum(convertibleFieldTypes).optional(),
  processed: z.number(),
  total: z.number(),
  unconverted: z.number(),
  message: z.string().optional(),
});
export type FieldChangeStatus = z.infer<typeof fieldChangeStatusSchema>;
