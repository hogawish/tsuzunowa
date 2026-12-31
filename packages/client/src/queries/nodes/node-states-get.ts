import type { NodeAttributes } from '@colanode/core';

/** Nodes as they are on the server now, whatever this device holds. */
export type NodeStatesGetQueryInput = {
  type: 'node.states.get';
  userId: string;
  /** At most `nodeStatesPageSize` of them. */
  ids: string[];
};

export type NodeStatesGetQueryOutput =
  /** Without those that are gone, or that this user may not read. */
  | { nodes: { id: string; attributes: NodeAttributes }[] }
  /** The server takes no more requests for now. In milliseconds, if it said. */
  | { nodes: null; retryAfter: number | undefined };

declare module '@colanode/client/queries' {
  interface QueryMap {
    'node.states.get': {
      input: NodeStatesGetQueryInput;
      output: NodeStatesGetQueryOutput;
    };
  }
}
