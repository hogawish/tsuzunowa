import type { SpaceAdminRecord } from '@colanode/core';

/** Null when the reader may not see the records of this space. */
export type SpaceAdminRecordsQueryInput = {
  type: 'space.admin.records';
  userId: string;
  spaceId: string;
};

declare module '@colanode/client/queries' {
  interface QueryMap {
    'space.admin.records': {
      input: SpaceAdminRecordsQueryInput;
      output: SpaceAdminRecord[] | null;
    };
  }
}
