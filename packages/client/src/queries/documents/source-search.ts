import { z } from 'zod/v4';
export const sourceSearchPageSchema = z.object({
  results: z.array(
    z.object({
      id: z.string(),
      kind: z.enum(['page', 'database', 'record']),
      name: z.string().nullable(),
      mode: z.enum(['normal', 'shared']),
      pageId: z.string().nullable(),
      databaseId: z.string().nullable(),
    })
  ),
  nextCursor: z.string().nullable(),
});
export type SourceSearchPage = z.infer<typeof sourceSearchPageSchema>;
export type SourceSearchInput = {
  type: 'source.search';
  userId: string;
  url: string;
  after?: string;
};
declare module '@colanode/client/queries' {
  interface QueryMap {
    'source.search': {
      input: SourceSearchInput;
      output: SourceSearchPage | null;
    };
  }
}
