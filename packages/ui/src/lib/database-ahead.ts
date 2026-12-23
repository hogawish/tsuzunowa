import type {
  DatabaseAheadFetchMutationInput,
  DatabaseAheadFetchMutationOutput,
} from '@colanode/client/mutations';

// A board asks once per column. Leave room for the other tables on the page.
const MAX_RUNNING = 4;

const waiting: (() => void)[] = [];
let running = 0;

const FAILED: DatabaseAheadFetchMutationOutput = {
  status: 'failed',
  rowCount: 0,
  hasMore: false,
};

/**
 * Asks for part of a database out of turn. Never throws: without an answer,
 * what was asked for still arrives with the stream. A request the reader has
 * left behind by the time its turn comes is not sent.
 */
export const fetchDatabaseAhead = async (
  input: DatabaseAheadFetchMutationInput,
  isLeft: () => boolean
): Promise<DatabaseAheadFetchMutationOutput> => {
  if (running >= MAX_RUNNING)
    await new Promise<void>((resolve) => waiting.push(resolve));
  running++;
  try {
    if (isLeft()) return FAILED;
    const result = await window.colanode.executeMutation(input);
    return result.success ? result.output : FAILED;
  } catch {
    return FAILED;
  } finally {
    running--;
    waiting.shift()?.();
  }
};
