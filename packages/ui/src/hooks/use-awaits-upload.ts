import type { LocalFileNode } from '@colanode/client/types';
import { FileStatus } from '@colanode/core';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useMetadata } from '@colanode/ui/hooks/use-metadata';

/**
 * Whether a file's contents are missing. While its space is still being read,
 * an old copy of the file looks the same as one that was never uploaded.
 */
export const useAwaitsUpload = (
  file: Pick<LocalFileNode, 'rootId' | 'status'>
): 'no' | 'unknown' | 'yes' => {
  const { userId } = useWorkspace();
  const [rootCaughtUp] = useMetadata<boolean>(
    'sync.root',
    `${userId}.${file.rootId}`
  );
  if (file.status !== FileStatus.Pending) return 'no';
  return rootCaughtUp === true ? 'yes' : 'unknown';
};
