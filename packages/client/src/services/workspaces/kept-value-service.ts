import type { Transaction } from 'kysely';

import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace';
import { eventBus } from '@colanode/client/lib/event-bus';
import {
  isSettled,
  mapKeptValue,
  writePlaceValue,
} from '@colanode/client/lib/kept-values';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import type { Event } from '@colanode/client/types/events';
import type { KeptValue } from '@colanode/client/types/kept-values';
import type { LocalNode } from '@colanode/client/types/nodes';
import { createDebugger } from '@colanode/core';

const debug = createDebugger('desktop:service:kept-value');

/** The values that gave way to somebody else's and wait for a choice. */
export class KeptValueService {
  private readonly workspace: WorkspaceService;
  /** The nodes that have some, so that other updates cost nothing. */
  private nodeIds = new Set<string>();
  private eventSubscriptionId: string | undefined;

  constructor(workspace: WorkspaceService) {
    this.workspace = workspace;
  }

  public async init(): Promise<void> {
    await this.readNodeIds();
    this.eventSubscriptionId ??= eventBus.subscribe((event) => {
      void this.handleEvent(event).catch((error) =>
        debug(`Could not settle kept values: ${error}`)
      );
    });
  }

  public destroy(): void {
    if (this.eventSubscriptionId)
      eventBus.unsubscribe(this.eventSubscriptionId);
    this.eventSubscriptionId = undefined;
  }

  /**
   * Keeps a value. It belongs in the transaction that gives the value up, so
   * that it is always in one place or the other. Call `changed` after it. A
   * second value for the same place replaces the first, which it was made from.
   */
  public async keep(
    trx: Transaction<WorkspaceDatabaseSchema>,
    { nodeId, place, base, mine }: Omit<KeptValue, 'createdAt'>
  ): Promise<void> {
    const latest = {
      mine: writePlaceValue(mine),
      created_at: new Date().toISOString(),
    };
    await trx
      .insertInto('kept_values')
      .values({
        node_id: nodeId,
        place,
        base: writePlaceValue(base),
        ...latest,
      })
      .onConflict((cb) => cb.columns(['node_id', 'place']).doUpdateSet(latest))
      .execute();
  }

  /** Has the screen show what is kept now. */
  public async changed(): Promise<void> {
    await this.readNodeIds();
    eventBus.publish({
      type: 'kept.values.changed',
      userId: this.workspace.userId,
    });
  }

  public async list(): Promise<KeptValue[]> {
    const rows = await this.workspace.database
      .selectFrom('kept_values')
      .selectAll()
      .orderBy('created_at', 'asc')
      .execute();
    return rows.map(mapKeptValue);
  }

  /**
   * Forgets a value the person decided against. One that was kept in the
   * meantime has another time and stays.
   */
  public async forget({
    nodeId,
    place,
    createdAt,
  }: Pick<KeptValue, 'nodeId' | 'place' | 'createdAt'>): Promise<void> {
    await this.workspace.database
      .deleteFrom('kept_values')
      .where('node_id', '=', nodeId)
      .where('place', '=', place)
      .where('created_at', '=', createdAt)
      .execute();
    await this.changed();
  }

  private async readNodeIds(): Promise<void> {
    const rows = await this.workspace.database
      .selectFrom('kept_values')
      .select('node_id')
      .distinct()
      .execute();
    this.nodeIds = new Set(rows.map((row) => row.node_id));
  }

  private async handleEvent(event: Event): Promise<void> {
    if (
      event.type !== 'node.updated' ||
      event.workspace.userId !== this.workspace.userId ||
      !this.nodeIds.has(event.node.id)
    )
      return;
    await this.settle(event.node);
  }

  /** Forgets values that the node has by now, whoever put them there. */
  private async settle(node: LocalNode): Promise<void> {
    const settled = (await this.list()).filter(
      (kept) => kept.nodeId === node.id && isSettled(node, kept)
    );
    for (const kept of settled) await this.forget(kept);
  }
}
