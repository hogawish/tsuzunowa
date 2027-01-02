import { useLiveQuery } from '@tanstack/react-db';

import { collections } from '@colanode/ui/collections';

export const useSignedInAccounts = () =>
  (
    useLiveQuery((q) => q.from({ accounts: collections.accounts })).data ?? []
  ).filter((account) => account.localAvailable !== false && account.token);
