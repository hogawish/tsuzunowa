import type { FastifyReply } from 'fastify';
import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  type AgentBodyEdit,
  AgentInputError,
  parseAgentBlocks,
  parseAgentInput,
} from '@colanode/core';
import { writeAgentBody } from '@colanode/server/lib/agent-bodies';
import { agentId, withAgentKey } from '@colanode/server/lib/agent-keys';
import {
  agentNodeParams,
  agentRevision,
  answerAgentInput,
  guardAgentRequests,
} from '@colanode/server/lib/agent-requests';
import { eventBus } from '@colanode/server/lib/event-bus';

const blockId = agentId.meta({ description: 'A block ID of this body' });
const insertSchema = z.strictObject({
  expectedRevision: agentRevision.nullable(),
  blocks: z.unknown().optional(),
  after: z
    .union(
      [z.enum(['start', 'end']), blockId],
      'Use "start", "end" or a block ID of this body'
    )
    .default('end'),
});
const replaceSchema = z.strictObject({
  expectedRevision: agentRevision,
  blocks: z.unknown().optional(),
  firstBlockId: blockId,
  lastBlockId: blockId.optional(),
});
const overwriteSchema = z.strictObject({
  expectedRevision: agentRevision,
  blocks: z.unknown().optional(),
});

type Change = {
  expectedRevision: string | null;
  blocks?: unknown;
  edit: AgentBodyEdit;
  action: string;
  /** Whether no blocks at all is a request too: to delete the range. */
  allowNone?: boolean;
};

const change = (
  request: {
    headers: { authorization?: string };
    params: z.infer<typeof agentNodeParams>;
  },
  reply: FastifyReply,
  read: () => Change
) =>
  answerAgentInput(reply, async () => {
    const { workspaceId, nodeId } = request.params;
    const result = await withAgentKey(
      request.headers.authorization,
      workspaceId,
      async (tx, workspace, scopes, keyId) => {
        const { allowNone, ...input } = read();
        const blocks = parseAgentBlocks(input.blocks);
        if (blocks.length === 0 && !allowNone)
          throw new AgentInputError('blocks', 'Give at least one block');
        return writeAgentBody(tx, workspace, scopes, keyId, {
          ...input,
          blocks,
          documentId: nodeId,
        });
      }
    );
    if (result === 'conflict')
      return reply.code(409).send({ message: 'Document revision changed.' });
    if (!result)
      return reply.code(403).send({ message: 'Agent operation unavailable.' });
    if (result.changed) {
      eventBus.publish({
        type: 'document.updated',
        workspaceId,
        documentId: nodeId,
      });
      eventBus.publish({
        type: 'document.update.created',
        workspaceId,
        documentId: nodeId,
        rootId: result.rootId,
      });
    }
    return {
      revision: result.revision,
      blockIds: result.createdIds,
      removedBlocks: result.removedIds.length,
    };
  });

export const agentBodyRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  guardAgentRequests(instance);
  const url = '/workspaces/:workspaceId/nodes/:nodeId/body/blocks';
  const schema = { params: agentNodeParams };

  instance.post(url, { schema }, (request, reply) =>
    change(request, reply, () => {
      const { after, ...input } = parseAgentInput(
        insertSchema,
        request.body,
        ''
      );
      return {
        ...input,
        edit: {
          type: 'insert',
          after:
            after === 'start' || after === 'end' ? after : { blockId: after },
        },
        action: 'body.blocks.insert',
      };
    })
  );

  instance.patch(url, { schema }, (request, reply) =>
    change(request, reply, () => {
      const { firstBlockId, lastBlockId, ...input } = parseAgentInput(
        replaceSchema,
        request.body,
        ''
      );
      return {
        ...input,
        edit: {
          type: 'replace',
          firstBlockId,
          lastBlockId: lastBlockId ?? firstBlockId,
        },
        action: 'body.blocks.replace',
        allowNone: true,
      };
    })
  );

  instance.put(url, { schema }, (request, reply) =>
    change(request, reply, () => ({
      ...parseAgentInput(overwriteSchema, request.body, ''),
      edit: { type: 'replace-all' },
      action: 'body.blocks.overwrite',
    }))
  );
  done();
};
