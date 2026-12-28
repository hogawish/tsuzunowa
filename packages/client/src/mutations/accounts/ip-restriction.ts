import type {
  IpRestrictionChangeInput,
  IpRestrictionResult,
} from '@colanode/core';

export type IpRestrictionChangeMutationInput = {
  type: 'ip-restriction.change';
  accountId: string;
} & IpRestrictionChangeInput;

/** Ends the time in which a change can still be taken back. */
export type IpRestrictionFinishMutationInput = {
  type: 'ip-restriction.finish';
  accountId: string;
  keep: boolean;
  expectedVersion: number;
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'ip-restriction.change': {
      input: IpRestrictionChangeMutationInput;
      output: IpRestrictionResult;
    };
    'ip-restriction.finish': {
      input: IpRestrictionFinishMutationInput;
      output: IpRestrictionResult;
    };
  }
}
