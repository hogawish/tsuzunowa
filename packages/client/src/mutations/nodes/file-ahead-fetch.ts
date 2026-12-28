import type { FileAheadInput } from '@colanode/core';

export type FileAheadFetchMutationInput = {
  type: 'file.ahead.fetch';
  userId: string;
  /**
   * `parent`: every file this node holds. `id`: this file.
   * `node`: this node, of any type, where something is archived.
   */
  by: Exclude<FileAheadInput['by'], 'children'>;
  id: string;
};

/**
 * `ready`: what was asked for is on this device.
 * `missing`: the server answered that there is no such file to be seen.
 * `skipped`: files come with the sync here, so there is nothing to ask for.
 * `failed`: no answer, or not one that can be used yet. It may be asked again.
 */
export type FileAheadFetchMutationOutput = {
  status: 'ready' | 'missing' | 'skipped' | 'failed';
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'file.ahead.fetch': {
      input: FileAheadFetchMutationInput;
      output: FileAheadFetchMutationOutput;
    };
  }
}
