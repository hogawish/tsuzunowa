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
  private readonly answers = new Map<string, Promise<Answer>>();

  private generation = 0;

  // A definition request may not know its root until the reply arrives.
  // Retire outstanding replies and their deduplication keys on access loss.
  public invalidate() {
    this.generation++;
    this.answers.clear();
  }

  constructor(private readonly workspace: WorkspaceService) {}

  public async fetch(request: Request): Promise<Answer> {
    const { synchronizer } = this.workspace;
    const reading = request.rootId
      ? synchronizer.isReadingFirst(request.rootId)
      : synchronizer.isReadingAnyFirst;
    if (this.workspace.readOnDemand || !reading) {
      if (!synchronizer.isReadingAnyFirst) this.answers.clear();
      return { status: 'skipped', rowCount: 0, hasMore: false };
    }

    const key = JSON.stringify(request);
    const existing = this.answers.get(key);
    if (existing) return existing;

    const generation = this.generation;
    const answer = this.ask(request, generation).catch((error): Answer => {
      debug(`Could not read database ${request.databaseId} ahead: ${error}`);
      if (this.answers.get(key) === answer) this.answers.delete(key);
      return { status: 'failed', rowCount: 0, hasMore: false };
    });
    if (this.answers.size >= 128)
      this.answers.delete(this.answers.keys().next().value!);
    this.answers.set(key, answer);
    return answer;
  }

  private async ask(
    { rootId: _rootId, ...request }: Request,
    generation: number
  ): Promise<Answer> {
    if (request.definition && (await this.holdsDefinition(request)))
      request.definition = undefined;

    const { rows } = request;
    if (rows?.include && !rows.filters.length && !rows.sorts.length) {
      // Rows asked for by name alone: leave out the ones already here.
      const count = rows.include.length;
      const held = await this.heldIds(rows.include);
      const missing = rows.include.filter((id) => !held.has(id));
      if (missing.length > 0)
        await this.request(
          {
            ...request,
            rows: { ...rows, include: missing },
          },
          generation,
          _rootId
        );
      return { status: 'ready', rowCount: count, hasMore: false };
    }

    if (!rows && !request.definition)
      return { status: 'ready', rowCount: 0, hasMore: false };
    const { rowCount, hasMore } = await this.request(
      request,
      generation,
      _rootId
    );
    return { status: 'ready', rowCount, hasMore };
  }

  private async request(
    input: DatabaseAheadInput,
    generation: number,
    expectedRoot?: string
  ) {
    if (generation !== this.generation) throw new Error('Workspace changed.');
    const output = await this.workspace.account.client
      .post(`v1/workspaces/${this.workspace.workspaceId}/database-ahead`, {
        json: input,
      })
      .json<DatabaseAheadOutput>();

    const rootId = output.nodes[0]?.rootId ?? expectedRoot;
    if (
      generation !== this.generation ||
      (expectedRoot && rootId !== expectedRoot) ||
      output.nodes.some((node) => node.rootId !== rootId)
    )
      throw new Error('Database scope changed.');
    if (rootId) {
      const current = () => {
        const membership =
          this.workspace.collaborations.getCollaboration(rootId);
        return (
          generation === this.generation &&
          !!membership &&
          !membership.deleted_at
        );
      };
      if (!current()) throw new Error('Access changed.');
      if (output.nodes.length)
        await this.workspace.nodes.createNodesAhead(output.nodes, current);
      if (!current()) throw new Error('Access changed.');
    }
    return output;
  }

  private async heldIds(ids: string[]) {
    const rows = await this.workspace.database
      .selectFrom('nodes')
      .select('id')
      .where('id', 'in', ids)
      .execute();
    return new Set(rows.map((row) => row.id));
  }

  // Without a name, the first view may be one this device has not heard of.
  private async holdsDefinition({ databaseId, definition }: Request) {
    if (!definition?.viewId) return false;
    if (!(await this.heldIds([definition.viewId])).size) return false;
    for (let id: string | null = databaseId; id; ) {
      const node: { parent_id: string | null } | undefined =
        await this.workspace.database
          .selectFrom('nodes')
          .select('parent_id')
          .where('id', '=', id)
          .executeTakeFirst();
      if (!node) return false;
      id = node.parent_id;
    }
    return true;
  }
}
