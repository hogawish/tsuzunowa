import { useEffect, useState } from 'react';

import type {
  FileAheadFetchMutationInput,
  FileAheadFetchMutationOutput,
} from '@colanode/client/mutations';

const RETRY_DELAYS = [1_000, 3_000, 10_000];
const LAST_RETRY_DELAY = 30_000;

/**
 * `asking`: it may still turn up. `here`: it is on this device, or is about to
 * show. `none`: there is nothing more to come. `offline`: no answer so far.
 */
export type FilesAhead = 'asking' | 'here' | 'none' | 'offline';

/**
 * Asks for files that the sync left out: all that a page, folder or row holds,
 * one by its own id, or any node where something is archived. Goes on asking for as long as it is on screen.
 */
export const useFilesAhead = (
  userId: string,
  by: FileAheadFetchMutationInput['by'],
  id: string,
  wanted = true
): FilesAhead => {
  const key = `${userId}.${by}.${id}`;
  const [state, setState] = useState<{ key: string; status: FilesAhead }>();

  useEffect(() => {
    if (!wanted) return;
    let left = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async (attempt: number) => {
      let status: FileAheadFetchMutationOutput['status'] = 'failed';
      try {
        const result = await window.colanode.executeMutation({
          type: 'file.ahead.fetch',
          userId,
          by,
          id,
        });
        if (result.success) status = result.output.status;
      } catch {
        // No answer. It is asked again below.
      }
      if (left) return;
      if (status !== 'failed') {
        setState({ key, status: status === 'ready' ? 'here' : 'none' });
        return;
      }
      setState({ key, status: 'offline' });
      timer = setTimeout(
        () => void ask(attempt + 1),
        RETRY_DELAYS[attempt] ?? LAST_RETRY_DELAY
      );
    };
    void ask(0);
    return () => {
      left = true;
      clearTimeout(timer);
      // Should it go missing again, the last answer says nothing about it.
      setState(undefined);
    };
  }, [userId, by, id, key, wanted]);

  return state?.key === key ? state.status : 'asking';
};
