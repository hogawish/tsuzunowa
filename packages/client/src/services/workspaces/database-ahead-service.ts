import type {
  DatabaseAheadFetchMutationInput,
  DatabaseAheadFetchMutationOutput,
} from '@colanode/client/mutations/nodes/database-ahead-fetch';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import {
  createDebugger,
  type DatabaseAheadInput,
  type DatabaseAheadOutput,
} from '@colanode/core';

type Request = Omit<DatabaseAheadFetchMutationInput, 'type' | 'userId'>;
type Answer = DatabaseAheadFetchMutationOutput;

const debug = createDebugger('desktop:service:database-ahead');

/**
 * Fetches the part of a database that is on screen while the space it is in
 * is still being read for the first time.
 */
export class DatabaseAheadService {
  // Asked already, or being asked. Two embeds of one view share an answer, and
  // so does a page that is left and opened again.
  private readonly answers = new Map<
    string,
    { rootId: string; answer: Promise<Answer>; token: { active: boolean } }
  >();

  // Invalidating one root must not discard another visible table's work.
  public invalidate(rootId?: string) {
    for (const [key, entry] of this.answers) {
      if (rootId && rootId !== entry.rootId) continue;
      entry.token.active = false;
      this.answers.delete(key);
    }
  }

  constructor(private readonly workspace: WorkspaceService) {}

  public async fetch(request: Request): Promise<Answer> {
    const { synchronizer } = this.workspace;
    const membership = this.workspace.collaborations.getCollaboration(
      request.rootId
    );
    if (
      this.workspace.readOnDemand ||
      !membership ||
      membership.deleted_at ||
      !synchronizer.isReadingFirst(request.rootId)
    ) {
      return { status: 'skipped', rowCount: 0, hasMore: false };
    }

    const key = JSON.stringify(request);
    const existing = this.answers.get(key);
    if (existing) return existing.answer;
    // Bound memory and preserve all pending revocation guards.
    if (this.answers.size >= 128)
      return { status: 'skipped', rowCount: 0, hasMore: false };
    const token = { active: true };
    const answer = this.ask(request, () => token.active).catch(
      (error): Answer => {
        debug(`Could not read database ${request.databaseId} ahead: ${error}`);
        if (this.answers.get(key) === entry) this.answers.delete(key);
        return { status: 'failed', rowCount: 0, hasMore: false };
      }
    );
    const entry = { rootId: request.rootId, answer, token };
    this.answers.set(key, entry);
    return entry.answer;
  }

  private async ask(
    { rootId, databaseId, rows }: Request,
    active: () => boolean
  ): Promise<Answer> {
    const input: DatabaseAheadInput = { databaseId, rows };
    const output = await this.workspace.account.client
      .post(`v1/workspaces/${this.workspace.workspaceId}/database-ahead`, {
        json: input,
      })
      .json<DatabaseAheadOutput>();

    const current = () => {
      const membership = this.workspace.collaborations.getCollaboration(rootId);
      return (
        active() &&
        this.workspace.synchronizer.isReadingFirst(rootId) &&
        !!membership &&
        !membership.deleted_at
      );
    };
    if (!current() || output.nodes.some((node) => node.rootId !== rootId))
      throw new Error('Database scope changed.');
    if (output.nodes.length)
      await this.workspace.nodes.createNodesAhead(output.nodes, current);
    if (!current()) throw new Error('Access changed.');
    return {
      status: 'ready',
      rowCount: output.rowCount,
      hasMore: output.hasMore,
    };
  }
}
