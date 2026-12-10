import { z } from 'zod/v4';

import { fieldAttributesSchema } from '../registry/nodes/field';
import { fieldValueSchema } from '../registry/nodes/field-value';

export const browseViewIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,30}$/);

export const browseViewListSchema = z.object({
  items: z.array(
    z.object({
      id: browseViewIdSchema,
      name: z.string(),
      layout: z.enum(['table', 'board', 'calendar', 'canvas']),
    })
  ),
  nextCursor: browseViewIdSchema.nullable(),
});

export const browseTableCursorSchema = z
  .string()
  .max(160)
  .regex(
    /^[A-Za-z0-9_-]{1,30}\.[A-Za-z0-9_-]{1,30}\.\d+\.\d+\.[A-Za-z0-9_-]{1,30}\.\d+$/
  );

export const browseTablePageSchema = z.object({
  nameField: z.string(),
  nameWidth: z.number().nullable(),
  columns: z.array(
    z.object({ field: fieldAttributesSchema, width: z.number().nullable() })
  ),
  rows: z.array(
    z.object({
      id: browseViewIdSchema,
      name: z.string(),
      fields: z.record(z.string(), fieldValueSchema),
    })
  ),
  nextCursor: browseTableCursorSchema.nullable(),
});

export type BrowseViewList = z.infer<typeof browseViewListSchema>;
export type BrowseTablePage = z.infer<typeof browseTablePageSchema>;

export const browseBoardVersionSchema = z
  .string()
  .max(42)
  .regex(/^\d+\.\d+$/);
export const browseBoardColumnIdSchema = z
  .string()
  .max(128)
  .refine((id) => id.isWellFormed() && !id.includes('\0'));
export const browseBoardColumnCursorSchema = z
  .string()
  .max(50)
  .regex(/^\d+\.\d+\.\d{1,6}$/);
export const browseBoardRowCursorSchema = z
  .string()
  .max(225)
  .refine((cursor) => {
    const boundary = cursor.lastIndexOf('.');
    return (
      /^[a-f0-9]{64}$/.test(cursor.slice(boundary + 1)) &&
      browseTableCursorSchema.safeParse(cursor.slice(0, boundary)).success
    );
  });

export const browseBoardColumnsSchema = z.object({
  version: browseBoardVersionSchema,
  columns: z.array(
    z.object({ id: browseBoardColumnIdSchema.nullable(), name: z.string() })
  ),
  nextCursor: browseBoardColumnCursorSchema.nullable(),
});
export const browseBoardPageSchema = browseTablePageSchema.extend({
  nextCursor: browseBoardRowCursorSchema.nullable(),
});

export type BrowseBoardColumns = z.infer<typeof browseBoardColumnsSchema>;
export type BrowseBoardPage = z.infer<typeof browseBoardPageSchema>;
