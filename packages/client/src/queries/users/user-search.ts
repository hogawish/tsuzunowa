import { User } from '@colanode/client/types/users';

export type UserSearchQueryInput = {
  type: 'user.search';
  searchQuery: string;
  userId: string;
  exclude?: string[];
  /** Leaves out people removed from the Workspace, and matches emails too. */
  forInvitation?: boolean;
};

declare module '@colanode/client/queries' {
  interface QueryMap {
    'user.search': {
      input: UserSearchQueryInput;
      output: User[];
    };
  }
}
