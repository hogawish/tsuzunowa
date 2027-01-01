import { KeptValue } from '@colanode/client/types/kept-values';

export type KeptValuesListQueryInput = {
  type: 'kept.values.list';
  userId: string;
};

declare module '@colanode/client/queries' {
  interface QueryMap {
    'kept.values.list': {
      input: KeptValuesListQueryInput;
      output: KeptValue[];
    };
  }
}
