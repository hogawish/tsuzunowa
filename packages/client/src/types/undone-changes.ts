import type { LocalNode } from '@colanode/client/types/nodes';
import type { DocumentContent } from '@colanode/core';

/**
 * A change that was saved on this device and then taken back, because the
 * server refused it. It is kept until the person has seen it, with what they
 * wrote.
 */
export type UndoneChange =
  | { type: 'node.create'; node: LocalNode; content: DocumentContent | null }
  | { type: 'node.update'; before: LocalNode; after: LocalNode }
  | { type: 'node.delete'; node: LocalNode }
  | { type: 'node.reaction' }
  | {
      type: 'document.update';
      node: LocalNode;
      before: DocumentContent | null;
      after: DocumentContent;
    }
  /**
   * The node went away with changes that had not reached the server. While
   * those are still being sent, this waits: they may come back with the node.
   */
  | {
      type: 'node.gone';
      node: LocalNode;
      content: DocumentContent | null;
      isWaiting?: true;
    }
  /** The person took back a deletion that the server had taken already. */
  | { type: 'node.undelete'; node: LocalNode };

export type StoredUndoneChange = { id: string; change: UndoneChange };
