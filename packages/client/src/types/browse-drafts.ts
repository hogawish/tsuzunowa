import type { JSONContent } from '@tiptap/core';
import { z } from 'zod/v4';

import { richTextContentSchema } from '@colanode/core';

const revision = z.string().regex(/^\d+$/).nullable();
const editorState = z
  .object({ type: z.literal('doc'), content: z.array(z.unknown()).optional() })
  .passthrough()
  .transform((document) => document as JSONContent);

export const browseDraftStateSchema = z.object({
  editor: editorState,
  base: richTextContentSchema.nullable(),
  revision,
  conflicted: z.literal(true).optional(),
  pendingSave: z
    .object({
      operationId: z.uuid(),
      revision,
      content: richTextContentSchema,
      editorHash: z.string().regex(/^[0-9a-f]{64}$/),
    })
    .nullable(),
});

export type BrowseDraftState = z.infer<typeof browseDraftStateSchema>;
export type BrowseDraftSummary = { id: string; updatedAt: number };
