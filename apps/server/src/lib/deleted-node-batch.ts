import type { DeletedNodeResult } from '@colanode/core';
import { createLogger } from '@colanode/server/lib/logger';
import { NotionRepairError } from '@colanode/server/lib/notion-repair-context';

const logger = createLogger('server:lib:deleted-node-batch');

// What is in between can give up on a request that takes longer.
const ANSWER_WITHIN = 10_000;

export const NOT_IN_TRASH =
  'This is not in the trash, or you cannot restore it.';

/**
 * One after another, each by itself, so that one that fails does not hold up
 * the others. Once the time is up it answers with what is done until then. The
 * first is always done, so that asking again comes to an end.
 */
export const doEach = async (
  nodeIds: string[],
  run: (
    nodeId: string
  ) => Promise<Pick<DeletedNodeResult, 'status' | 'movedTo'>>,
  within = ANSWER_WITHIN
): Promise<DeletedNodeResult[]> => {
  const until = Date.now() + within;
  const results: DeletedNodeResult[] = [];
  for (const nodeId of nodeIds) {
    if (results.length > 0 && Date.now() >= until) break;
    try {
      results.push({ nodeId, ...(await run(nodeId)), message: null });
    } catch (error) {
      results.push({
        nodeId,
        status: 'failed',
        movedTo: null,
        message: explain(error),
      });
    }
  }
  return results;
};

const explain = (error: unknown) => {
  if (error instanceof NotionRepairError)
    return error.status === 403 ? NOT_IN_TRASH : error.message;
  logger.error(error, 'Could not change something in the trash');
  return 'Something went wrong. Try again in a moment.';
};
