import { z } from 'zod/v4';

export const bodySearchPageSchema = z.object({
  results: z.array(
    z.object({
      id: z.string(),
      kind: z.enum(['page', 'record']),
      name: z.string().nullable(),
      snippet: z.string(),
      folderShareOnly: z.literal(true).optional(),
    })
  ),
  nextCursor: z.string().nullable(),
});

export type BodySearchPage = z.infer<typeof bodySearchPageSchema>;

export type BodySearchQueryInput = {
  type: 'body.search';
  userId: string;
  query: string;
  cursor?: string;
};

declare module '@colanode/client/queries' {
  interface QueryMap {
    'body.search': {
      input: BodySearchQueryInput;
      output: BodySearchPage | null;
    };
  }
}
