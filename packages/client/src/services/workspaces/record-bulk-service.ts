import type {
  SelectNode,
  SelectNodeUpdate,
} from '@colanode/client/databases/workspace';
import { eventBus } from '@colanode/client/lib/event-bus';
import { mapNode } from '@colanode/client/lib/mappers';
import { listNodeEdits } from '@colanode/client/lib/node-edits';
import { changeRecordField } from '@colanode/client/lib/record-fields';
import { SyncWaitError } from '@colanode/client/lib/sync-wait';
import { fetchNodeTree } from '@colanode/client/lib/utils';
import {
  MutationError,
  MutationErrorCode,
  RECORDS_PER_CHANGE,
  type RecordFieldsSetMutationInput,
  type RecordFieldsSetMutationOutput,
} from '@colanode/client/mutations';
import type { UpdateNodeResult } from '@colanode/client/services/workspaces/node-service';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import type { LocalNode, LocalRecordNode } from '@colanode/client/types';
import {
  type FieldAttributes,
  generateId,
  getNodeModel,
  IdType,
  type RecordAttributes,
  type UpdateNodeMutationData,
  WorkspaceStatus,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';

const refused = (message: string) =>
  new MutationError(MutationErrorCode.Unknown, message);

const REASONS: Record<Exclude<UpdateNodeResult, 'success'>, string> = {
  not_found: 'The row is not here any more.',
  unauthorized: 'You are not allowed to edit it.',
  failed: 'It was being changed at the same time.',
  invalid_attributes: 'The value does not fit.',
};

type Change = {
  node: LocalRecordNode;
  attributes: RecordAttributes;
  update: Uint8Array;
};

/**
 * Changes one field of many records. Each record gets an update of its own, as
 * if it was edited alone, and all of them are written in one transaction: in a
 * browser every transaction waits for the disk.
 */
export class RecordBulkService {
  constructor(private readonly workspace: WorkspaceService) {}

  public async setField(
    input: RecordFieldsSetMutationInput
  ): Promise<RecordFieldsSetMutationOutput> {
    const { database, nodes } = this.workspace;
    const ids = [...new Set(input.recordIds)];
    if (ids.length > RECORDS_PER_CHANGE)
      throw refused(`Up to ${RECORDS_PER_CHANGE} rows can be changed at once.`);
    if (this.workspace.status === WorkspaceStatus.Readonly)
      throw new MutationError(
        MutationErrorCode.WorkspaceReadonly,
        'This workspace is read-only.'
      );
    const tree = await fetchNodeTree(database, input.databaseId);
    const field = this.readField(tree, input);

    try {
      await nodes.prepareNodeStates(ids, true);
    } catch (error) {
      if (error instanceof SyncWaitError)
        return { waitFor: error.delay, failures: [] };
      throw error;
    }

    const [rows, states, updates, edits] = await Promise.all([
      database.selectFrom('nodes').selectAll().where('id', 'in', ids).execute(),
      database
        .selectFrom('node_states')
        .select(['id', 'state'])
        .where('id', 'in', ids)
        .execute(),
      database
        .selectFrom('node_updates')
        .selectAll()
        .where('node_id', 'in', ids)
        .execute(),
      listNodeEdits(database, ids),
    ]);
    const rowById = new Map(rows.map((row) => [row.id, row]));
    const stateById = new Map(states.map(({ id, state }) => [id, state]));
    const edited = new Set(edits.map(({ nodeId }) => nodeId));
    const updatesById = new Map<string, SelectNodeUpdate[]>();
    for (const update of updates) {
      const list = updatesById.get(update.node_id) ?? [];
      list.push(update);
      updatesById.set(update.node_id, list);
    }

    const failures: RecordFieldsSetMutationOutput['failures'] = [];
    const changes: Change[] = [];
    const alone: LocalRecordNode[] = [];
    const change = (attributes: RecordAttributes, node: LocalRecordNode) =>
      changeRecordField(attributes, input.change, {
        databaseId: input.databaseId,
        field,
        shown: node.fields[field.id] ?? null,
      });

    for (const id of ids) {
      const row = rowById.get(id);
      const node = row && mapNode(row);
      if (!node || node.type !== 'record') {
        failures.push({ id, reason: REASONS.not_found });
        continue;
      }
      if (node.locked) {
        failures.push({ id, reason: 'This page is locked.' });
        continue;
      }
      const state = stateById.get(id);
      const own = updatesById.get(id) ?? [];
      const isUnconfirmed =
        BigInt(node.serverRevision) === BigInt(0) && own.length > 0;
      if (edited.has(id) || (!state && !isUnconfirmed)) {
        alone.push(node);
        continue;
      }
      try {
        const ydoc = new YDoc(isUnconfirmed ? undefined : state);
        for (const { data } of own) ydoc.applyUpdate(data);
        const attributes = change(ydoc.getObject<RecordAttributes>(), node);
        if (!this.canUpdate(tree, node, attributes)) {
          failures.push({ id, reason: REASONS.unauthorized });
          continue;
        }
        const update = ydoc.update(
          getNodeModel('record').attributesSchema,
          attributes
        );
        if (update)
          changes.push({
            node,
            attributes: ydoc.getObject<RecordAttributes>(),
            update,
          });
      } catch (error) {
        failures.push({ id, reason: this.readReason(error) });
      }
    }

    // One that changed since it was read is changed again by itself.
    alone.push(...(await this.write(changes)));
    for (const node of alone) {
      try {
        const result = await nodes.updateNode<RecordAttributes>(
          node.id,
          (attributes) => change(attributes, node)
        );
        if (result !== 'success')
          failures.push({ id: node.id, reason: REASONS[result] });
      } catch (error) {
        failures.push({ id: node.id, reason: this.readReason(error) });
      }
    }
    return { waitFor: 0, failures };
  }

  /** The field as it is now, if it can still take what was chosen. */
  private readField(
    tree: LocalNode[],
    { databaseId, fieldId, change }: RecordFieldsSetMutationInput
  ): FieldAttributes {
    const parent = tree.at(-1);
    const field =
      parent?.id === databaseId && parent.type === 'database'
        ? parent.fields[fieldId]
        : undefined;
    if (!field) throw refused('The column is not here any more.');
    if (change.action !== 'set' && field.type !== 'multi_select')
      throw refused('The type of the column was changed.');
    if (field.type === 'select' || field.type === 'multi_select') {
      const value =
        change.action === 'set' ? change.value?.value : change.optionIds;
      const chosen = Array.isArray(value) ? value : value ? [value] : [];
      if (
        change.action !== 'remove' &&
        chosen.some((id) => !field.options?.[String(id)])
      )
        throw refused('An option is not here any more.');
    }
    return field;
  }

  private canUpdate(
    tree: LocalNode[],
    node: LocalRecordNode,
    attributes: RecordAttributes
  ): boolean {
    return getNodeModel('record').canUpdateAttributes({
      user: {
        id: this.workspace.userId,
        role: this.workspace.role,
        groupRoles: this.workspace.collaborations.getGroupRoles(),
        workspaceId: this.workspace.workspaceId,
        accountId: this.workspace.accountId,
      },
      tree: [...tree, node],
      node,
      attributes,
    });
  }

  private readReason(error: unknown): string {
    return error instanceof Error && error.message
      ? error.message
      : REASONS.failed;
  }

  /** Writes the changes, and returns those whose record was changed before. */
  private async write(changes: Change[]): Promise<LocalRecordNode[]> {
    if (changes.length === 0) return [];
    const { database, userId, workspaceId, accountId } = this.workspace;
    const updatedAt = new Date().toISOString();
    const { written, missed } = await database
      .transaction()
      .execute(async (trx) => {
        const written: SelectNode[] = [];
        const missed: LocalRecordNode[] = [];
        const sent: { nodeId: string; id: string; data: Uint8Array }[] = [];
        for (const { node, attributes, update } of changes) {
          const row = await trx
            .updateTable('nodes')
            .returningAll()
            .set({
              attributes: JSON.stringify(attributes),
              updated_at: updatedAt,
              updated_by: userId,
              local_revision: (
                BigInt(node.localRevision) + BigInt(1)
              ).toString(),
            })
            .where('id', '=', node.id)
            .where('local_revision', '=', node.localRevision)
            .executeTakeFirst();
          if (!row) {
            missed.push(node);
            continue;
          }
          written.push(row);
          sent.push({
            nodeId: node.id,
            id: generateId(IdType.Update),
            data: update,
          });
        }
        if (sent.length === 0) return { written, missed };
        await trx
          .insertInto('node_updates')
          .values(
            sent.map(({ nodeId, id, data }) => ({
              id,
              node_id: nodeId,
              data,
              created_at: updatedAt,
            }))
          )
          .execute();
        await trx
          .insertInto('mutations')
          .values(
            sent.map(({ nodeId, id, data }) => {
              const mutation: UpdateNodeMutationData = {
                nodeId,
                updateId: id,
                data: encodeState(data),
                createdAt: updatedAt,
              };
              return {
                id: generateId(IdType.Mutation),
                type: 'node.update' as const,
                data: JSON.stringify(mutation),
                created_at: updatedAt,
                retries: 0,
              };
            })
          )
          .execute();
        return { written, missed };
      });

    for (const row of written)
      eventBus.publish({
        type: 'node.updated',
        workspace: { workspaceId, userId, accountId },
        node: mapNode(row),
      });
    if (written.length > 0) void this.workspace.mutations.scheduleSync();
    return missed;
  }
}
