import type { Mutation, UpdateNodeMutationData } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { SelectNode } from '@colanode/server/data/schema';
import { chatPolicyAllowsNode } from '@colanode/server/lib/chat-policy';
import { createLogger } from '@colanode/server/lib/logger';

const logger = createLogger('server:lib:nodes-ahead');

const NODES_READ_TOGETHER = 50;

/** What a change to a node is checked against and applied to. */
export type NodeToChange = {
  /** The node, after all that it is in, the Space first. */
  tree: SelectNode[];
  updates: { data: Uint8Array }[];
};

/**
 * Reads the nodes that one request changes, 50 at a time, as asking for each
 * of them took longer than saving them. What is read can be out of date when
 * its turn comes. The write notices that, and the node is then read again.
 */
export class NodesAhead {
  private readonly changes: UpdateNodeMutationData[];
  private readonly saved = new Set<string>();
  private known = new Map<string, NodeToChange>();
  private position = 0;

  constructor(
    private readonly workspaceId: string,
    mutations: Mutation[]
  ) {
    this.changes = mutations.flatMap((mutation) =>
      mutation.type === 'node.update' ? [mutation.data] : []
    );
  }

  /**
   * To be asked for every change of a node, in the order of the request.
   * Undefined if the node has to be read on its own.
   */
  public async next(nodeId: string): Promise<NodeToChange | undefined> {
    if (this.changes.length < 2) return undefined;
    const start = this.position++;
    if (start % NODES_READ_TOGETHER === 0) {
      this.known = new Map();
      try {
        this.known = await this.read(
          this.changes.slice(start, start + NODES_READ_TOGETHER)
        );
      } catch (error) {
        // Nothing was written yet. Each of these is read on its own then.
        logger.warn(error, 'Failed to read nodes ahead');
      }
    }

    const node = this.known.get(nodeId);
    this.known.delete(nodeId);
    // Written by this very request since, so it is known to be out of date.
    return node?.tree.some(({ id }) => this.saved.has(id)) ? undefined : node;
  }

  public markSaved(nodeId: string) {
    this.saved.add(nodeId);
  }

  private async read(changes: UpdateNodeMutationData[]) {
    const known = new Map<string, NodeToChange>();
    const nodeIds = [...new Set(changes.map(({ nodeId }) => nodeId))];
    const paths = await database
      .selectFrom('node_paths')
      .select(['ancestor_id', 'descendant_id'])
      .where('descendant_id', 'in', nodeIds)
      .orderBy('level', 'desc')
      .execute();
    if (paths.length === 0) return known;

    // The nodes come before their updates. An update that arrives in between
    // then shows in the revision of the node when it is written.
    const nodes = await database
      .selectFrom('nodes')
      .selectAll()
      .where('id', 'in', [...new Set(paths.map((path) => path.ancestor_id))])
      .where('workspace_id', '=', this.workspaceId)
      .execute();
    const readable = await database
      .selectFrom('nodes')
      .select('id')
      .where('id', 'in', nodeIds)
      .where((eb) =>
        chatPolicyAllowsNode(eb.ref('nodes.id'), eb.ref('nodes.workspace_id'))
      )
      .execute();
    const repeated = await database
      .selectFrom('node_updates')
      .select('id')
      .where(
        'id',
        'in',
        changes.map(({ updateId }) => updateId)
      )
      .execute();
    const updates = await database
      .selectFrom('node_updates')
      .select(['node_id', 'data'])
      .where('node_id', 'in', nodeIds)
      .orderBy('id', 'desc')
      .execute();

    const nodesById = new Map(nodes.map((node) => [node.id, node]));
    const repeatedIds = new Set(repeated.map(({ id }) => id));
    for (const { id } of readable) known.set(id, { tree: [], updates: [] });
    for (const { nodeId, updateId } of changes)
      if (repeatedIds.has(updateId)) known.delete(nodeId);
    for (const { ancestor_id, descendant_id } of paths) {
      const node = nodesById.get(ancestor_id);
      // Deleted by now, or of another workspace.
      if (!node) known.delete(descendant_id);
      else known.get(descendant_id)?.tree.push(node);
    }
    for (const { node_id, data } of updates)
      known.get(node_id)?.updates.push({ data });
    return known;
  }
}
