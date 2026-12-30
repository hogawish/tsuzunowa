import type { SpaceDownloadsSettings } from '@colanode/core';

/** Null for people who may not see it, and with an older server. */
export type SpaceDownloadsQueryInput = {
  type: 'space.downloads';
  userId: string;
  spaceId: string;
};

declare module '@colanode/client/queries' {
  interface QueryMap {
    'space.downloads': {
      input: SpaceDownloadsQueryInput;
      output: SpaceDownloadsSettings | null;
    };
  }
}
