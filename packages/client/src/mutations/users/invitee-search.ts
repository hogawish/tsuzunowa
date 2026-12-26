import type { InviteeSearchInput, InviteeSearchResult } from '@colanode/core';

export type InviteeSearchMutationInput = {
  type: 'invitee.search';
  userId: string;
} & InviteeSearchInput;

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'invitee.search': {
      input: InviteeSearchMutationInput;
      output: InviteeSearchResult;
    };
  }
}
