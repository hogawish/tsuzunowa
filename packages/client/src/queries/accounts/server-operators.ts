import type { ServerOperators } from '@colanode/core';

export type ServerOperatorsQueryInput = {
  type: 'server-operators.get';
  accountId: string;
};

declare module '@colanode/client/queries' {
  interface QueryMap {
    'server-operators.get': {
      input: ServerOperatorsQueryInput;
      output: ServerOperators;
    };
  }
}
