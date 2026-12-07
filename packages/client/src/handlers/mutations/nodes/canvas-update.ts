import { WorkspaceMutationHandlerBase } from '@colanode/client/handlers/mutations/workspace-mutation-handler-base';
import { mapNode } from '@colanode/client/lib/mappers';
import type { MutationHandler } from '@colanode/client/lib/types';
import type { CanvasUpdateMutationInput } from '@colanode/client/mutations/nodes/canvas-update';
import {
  applyCanvasOperation,
  canvasOperationSchema,
  type DatabaseViewAttributes,
} from '@colanode/core';

export class CanvasUpdateMutationHandler
  extends WorkspaceMutationHandlerBase
  implements MutationHandler<CanvasUpdateMutationInput>
{
  async handleMutation(input: CanvasUpdateMutationInput) {
    const workspace = this.getWorkspace(input.userId);
    const operation = canvasOperationSchema.parse(input.operation);
    const ids =
      operation.action === 'move'
        ? [operation.recordId]
        : operation.action === 'connect'
          ? [operation.connection.source, operation.connection.target]
          : [];
    for (const id of ids) {
      const record = await workspace.database
        .selectFrom('nodes')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      const attributes = record ? mapNode(record) : null;
      if (
        attributes?.type !== 'record' ||
        attributes.databaseId !== input.databaseId
      )
        throw new Error('Choose records from this database.');
    }
    const result = await workspace.nodes.updateNode<DatabaseViewAttributes>(
      input.viewId,
      (view) => {
        if (
          view.type !== 'database_view' ||
          view.layout !== 'canvas' ||
          view.parentId !== input.databaseId
        )
          throw new Error('This canvas has changed. Open the view again.');
        return {
          ...view,
          canvas: applyCanvasOperation(view.canvas, operation),
        };
      }
    );
    if (result !== 'success')
      throw new Error(`Could not save the canvas: ${result}`);
    return { success: true };
  }
}
