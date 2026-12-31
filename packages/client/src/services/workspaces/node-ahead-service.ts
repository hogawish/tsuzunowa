import type { NodeAheadFetchMutationOutput } from '@colanode/client/mutations/nodes/node-ahead-fetch';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import {
  createDebugger,
  type NodeAheadInput,
  type NodeAheadOutput,
} from '@colanode/core';

type Request = {
  /** Known once the server has answered. */
  rootId?: string;
  active: boolean;
  /** Deleted while this was on its way. The answer may still have them. */
  deleted: Set<string>;
  answer: Promise<NodeAheadFetchMutationOutput>;
};

const debug = createDebugger('desktop:service:node-ahead');

/**
 * Fetches a page the reader has opened, with what is above it and what it
 * shows, when the first read of its space has not reached it yet. The sync
 * position stays where it is, and the stream passes over what is here.
 */
export class NodeAheadService {
  private readonly requests = new Map<string, Request>();

  constructor(private readonly workspace: WorkspaceService) {}

  /** The reader lost a space, or the workspace is closing. */
  public invalidate(rootId?: string) {
    for (const [nodeId, request] of this.requests) {
      // Until the answer comes the space is not known, so it may be this one.
      if (rootId && request.rootId && request.rootId !== rootId) continue;
      request.active = false;
      this.requests.delete(nodeId);
    }
  }

  public noteDeleted(nodeId: string) {
    for (const request of this.requests.values()) request.deleted.add(nodeId);
  }

  public async fetch(nodeId: string): Promise<NodeAheadFetchMutationOutput> {
    if (
      this.workspace.readOnDemand ||
      !this.workspace.synchronizer.isReadingAnyFirst()
    )
      return { status: 'skipped' };
    const existing = this.requests.get(nodeId);
    if (existing) return existing.answer;

    const request: Request = {
      active: true,
      deleted: new Set(),
      answer: Promise.resolve({ status: 'failed' }),
    };
    this.requests.set(nodeId, request);
    request.answer = this.ask(nodeId, request)
      .catch((error): NodeAheadFetchMutationOutput => {
        debug(`Could not read node ${nodeId} ahead: ${error}`);
        return { status: 'failed' };
      })
      .finally(() => {
        if (this.requests.get(nodeId) === request) this.requests.delete(nodeId);
      });
    return request.answer;
  }

  private async ask(
    nodeId: string,
    request: Request
  ): Promise<NodeAheadFetchMutationOutput> {
    const input: NodeAheadInput = { nodeId };
    const { nodes } = await this.workspace.account.client
      .post(`v1/workspaces/${this.workspace.workspaceId}/node-ahead`, {
        json: input,
      })
      .json<NodeAheadOutput>();
    const rootId = nodes[0]?.rootId;
    if (!rootId) return { status: 'ready' };
    if (nodes.some((node) => node.rootId !== rootId))
      throw new Error('The answer covers more than one space.');
    request.rootId = rootId;

    const authorized = () => {
      const membership = this.workspace.collaborations.getCollaboration(rootId);
      return request.active && !!membership && !membership.deleted_at;
    };
    const current = () =>
      authorized() &&
      this.workspace.synchronizer.isReadingFirst(rootId) &&
      !nodes.some((node) => request.deleted.has(node.id));
    if (!current()) throw new Error('The space changed.');
    const unsaved = await this.workspace.nodes.createNodesAhead(
      nodes,
      current,
      (id) => authorized() && !request.deleted.has(id)
    );
    if (!current()) throw new Error('The space changed.');
    if (unsaved.length > 0) throw new Error('Not all of it could be stored.');
    return { status: 'ready' };
  }
}
