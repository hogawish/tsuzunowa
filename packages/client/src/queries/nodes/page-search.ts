import { LocalPageNode } from '@colanode/client/types/nodes';

export type PageSearchQueryInput = {
  type: 'page.search';
  userId: string;
  searchQuery: string;
  exclude: string[];
  limit: number;
};

declare module '@colanode/client/queries' {
  interface QueryMap {
    'page.search': {
      input: PageSearchQueryInput;
      output: LocalPageNode[];
    };
  }
}
