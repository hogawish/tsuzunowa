import type { SpaceDownloads } from '@colanode/core';

export type SpaceDownloadsSetInput = {
  type: 'space.downloads.set';
  userId: string;
  spaceId: string;
  downloads: SpaceDownloads;
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'space.downloads.set': {
      input: SpaceDownloadsSetInput;
      output: { success: true };
    };
  }
}
