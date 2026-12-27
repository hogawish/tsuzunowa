import { WorkspaceMutationHandlerBase } from '@colanode/client/handlers/mutations/workspace-mutation-handler-base';
import { MutationHandler } from '@colanode/client/lib/types';
import {
  MutationError,
  MutationErrorCode,
  SpaceChildReorderMutationInput,
  SpaceChildReorderMutationOutput,
} from '@colanode/client/mutations';
import { getSpaceChildIndex, SpaceAttributes } from '@colanode/core';

export class SpaceChildReorderMutationHandler
  extends WorkspaceMutationHandlerBase
  implements MutationHandler<SpaceChildReorderMutationInput>
{
  async handleMutation(
    input: SpaceChildReorderMutationInput
  ): Promise<SpaceChildReorderMutationOutput> {
    const workspace = this.getWorkspace(input.userId);
    const children = await workspace.database
      .selectFrom('nodes')
      .where('parent_id', '=', input.parentId ?? input.spaceId)
      .where('root_id', '=', input.spaceId)
      .orderBy('id')
      .selectAll()
      .execute();

    if (children.length === 0) {
      throw new MutationError(
        MutationErrorCode.SpaceUpdateFailed,
        'Space has no children.'
      );
    }

    if (
      !children.some((child) => child.id === input.childId) ||
      input.after === input.childId ||
      (input.after !== null &&
        !children.some((child) => child.id === input.after))
    ) {
      throw new MutationError(
        MutationErrorCode.SpaceUpdateFailed,
        'Choose another item in the same parent.'
      );
    }

    const result = await workspace.nodes.updateNode<SpaceAttributes>(
      input.spaceId,
      (attributes) => {
        const newIndex = getSpaceChildIndex(
          attributes.children ?? {},
          children.map(({ id }) => id),
          input.childId,
          input.after
        );

        if (!newIndex) {
          throw new MutationError(
            MutationErrorCode.SpaceUpdateFailed,
            'Failed to generate new index.'
          );
        }

        const childrenSettings = attributes.children ?? {};
        childrenSettings[input.childId] = {
          ...(childrenSettings[input.childId] ?? {}),
          id: input.childId,
          index: newIndex,
        };

        attributes.children = childrenSettings;
        return attributes;
      }
    );

    if (result === 'unauthorized') {
      throw new MutationError(
        MutationErrorCode.SpaceUpdateForbidden,
        "You don't have permission to update this space."
      );
    }

    if (result !== 'success') {
      throw new MutationError(
        MutationErrorCode.SpaceUpdateFailed,
        `Could not save the order: ${result}`
      );
    }

    return {
      success: true,
    };
  }
}
