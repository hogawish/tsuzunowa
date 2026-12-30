import { z } from 'zod/v4';

import { ZOD_BLOCKS_DESCRIPTION } from '@colanode/core/lib/constants';
import { blockSchema } from '@colanode/core/registry/block';

export const richTextContentSchema = z.object({
  type: z.literal('rich_text'),
  blocks: z
    .record(z.string(), blockSchema)
    .describe(ZOD_BLOCKS_DESCRIPTION),
});

export type RichTextContent = z.infer<typeof richTextContentSchema>;
