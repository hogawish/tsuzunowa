import type {
  IpRange,
  IpRestrictionPreview,
  IpRestrictionSettings,
} from '@colanode/core';

export type IpRestrictionQueryInput = {
  type: 'ip-restriction.get';
  accountId: string;
  /** The oldest history entry of the page before. */
  before?: number;
};

export type IpRestrictionPreviewQueryInput = {
  type: 'ip-restriction.preview';
  accountId: string;
  ranges: IpRange[];
};

declare module '@colanode/client/queries' {
  interface QueryMap {
    'ip-restriction.get': {
      input: IpRestrictionQueryInput;
      output: IpRestrictionSettings;
    };
    'ip-restriction.preview': {
      input: IpRestrictionPreviewQueryInput;
      output: IpRestrictionPreview;
    };
  }
}
