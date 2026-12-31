import { UnsavedNodesError } from '@colanode/client/services/workspaces/node-service';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import { createDebugger, nodeCatchUpPageSize } from '@colanode/core';

type Request = {
  active: boolean;
  /** What is being written of the answer. */
  writing: Promise<void>;
};

const debug = createDebugger('desktop:service:root-ahead');

const RETRY_DELAYS = [1_000, 4_000, 15_000];

/**
 * Brings a space itself up to date as soon as this device knows of the access
 * to it, ahead of what the space holds. The stream hands a space out in the
 * order it was written, and adding someone is the last thing written to it, so
 * its name would otherwise only show once everything in it has arrived. The
 * sync position stays where it is, and the stream passes over what is here.
 */
export class RootAheadService {
  private readonly waiting = new Set<string>();
  private readonly requests = new Map<string, Request>();
  private readonly attempts = new Map<string, number>();
  private readonly retries = new Map<string, ReturnType<typeof setTimeout>>();
  private running = false;
  private closed = false;

  constructor(private readonly workspace: WorkspaceService) {}

  /**
   * Asks again when a request for this space is already on its way, as that
   * answer can be from before the change that led here.
   */
  public fetch(rootId: string): void {
    if (this.closed || this.workspace.readOnDemand) return;
    this.clearRetry(rootId);
    this.waiting.add(rootId);
    void this.run();
  }

  /**
   * The reader lost a space, or the workspace is closing. Resolves once
   * nothing more of an earlier answer is written.
   */
  public async invalidate(rootId?: string): Promise<void> {
    if (rootId === undefined) this.closed = true;
    const rootIds =
      rootId === undefined
        ? [...this.waiting, ...this.requests.keys(), ...this.retries.keys()]
        : [rootId];
    const writing: Promise<void>[] = [];
    for (const id of rootIds) {
      this.clearRetry(id);
      this.waiting.delete(id);
      this.attempts.delete(id);
      const request = this.requests.get(id);
      if (!request) continue;
      request.active = false;
      writing.push(request.writing);
    }
    await Promise.all(writing);
  }

  private async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      // Spaces given together are asked for together.
      while (this.waiting.size > 0) {
        const rootIds = [...this.waiting].slice(0, nodeCatchUpPageSize);
        for (const id of rootIds) this.waiting.delete(id);
        await this.ask(rootIds);
      }
    } finally {
      this.running = false;
    }
  }

  private async ask(rootIds: string[]): Promise<void> {
    for (const id of rootIds)
      this.requests.set(id, { active: true, writing: Promise.resolve() });
    const requests = new Map(this.requests);
    const canContinue = (id: string) => {
      const membership = this.workspace.collaborations.getCollaboration(id);
      return (
        requests.get(id)?.active === true &&
        !!membership &&
        !membership.deleted_at
      );
    };

    try {
      await this.workspace.nodes.readNodesNow(
        rootIds,
        canContinue,
        (writing) => {
          // How it ends is for the caller. Whoever waits only needs the end.
          const ended = writing.catch(() => {});
          for (const request of requests.values()) request.writing = ended;
        }
      );
      for (const id of rootIds) this.attempts.delete(id);
    } catch (error) {
      debug(`Could not read spaces ahead: ${error}`);
      const failed =
        error instanceof UnsavedNodesError ? new Set(error.nodeIds) : undefined;
      for (const id of rootIds) {
        if (failed && !failed.has(id)) this.attempts.delete(id);
        else if (canContinue(id) && isWorthRetrying(error)) this.retryLater(id);
      }
    } finally {
      for (const id of rootIds) this.requests.delete(id);
    }
  }

  private retryLater(rootId: string): void {
    const attempt = this.attempts.get(rootId) ?? 0;
    const delay = RETRY_DELAYS[attempt];
    if (this.closed || delay === undefined) {
      this.attempts.delete(rootId);
      return;
    }
    this.attempts.set(rootId, attempt + 1);
    this.clearRetry(rootId);
    this.retries.set(
      rootId,
      setTimeout(() => this.fetch(rootId), delay)
    );
  }

  private clearRetry(rootId: string): void {
    clearTimeout(this.retries.get(rootId));
    this.retries.delete(rootId);
  }
}

/** An older server does not have this request, and will not on a retry. */
const isWorthRetrying = (error: unknown) => {
  const status = (error as { response?: { status?: number } } | undefined)
    ?.response?.status;
  return status === undefined || status >= 500 || status === 429;
};
