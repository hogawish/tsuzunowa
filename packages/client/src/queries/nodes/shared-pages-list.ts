export type SharedPageListItem = {
  id: string;
  name: string;
  /** Set where shares can reach everything below, and end at any time. */
  partialSync?: true;
};

export type SharedPagesListQueryInput = {
  type: 'shared.pages.list';
  userId: string;
};

declare module '@colanode/client/queries' {
  interface QueryMap {
    'shared.pages.list': {
      input: SharedPagesListQueryInput;
      output: SharedPageListItem[];
    };
  }
}
