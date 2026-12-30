import { useQuery, useQueryClient } from '@tanstack/react-query';

import { useWorkspace } from '@colanode/ui/contexts/workspace';

/**
 * Whether this person may download a file. Null when the server cannot say,
 * and undefined until it has answered. Until then, a refusal for the previous
 * file of the same space stands, so that Save does not show up for a moment.
 */
export const useCanDownload = (
  { id: fileId, rootId }: { id: string; rootId?: string },
  enabled = true
) => {
  const { userId } = useWorkspace();
  const queryClient = useQueryClient();
  const previous = ['file.download.permission.previous', userId, rootId];
  const { data } = useQuery({
    queryKey: ['file.download.permission.get', userId, fileId],
    queryFn: async () => {
      const allowed = await window.colanode.executeQuery({
        type: 'file.download.permission.get',
        fileId,
        userId,
      });
      queryClient.setQueryData(previous, allowed);
      return allowed;
    },
    placeholderData: () =>
      queryClient.getQueryData(previous) === false ? false : undefined,
    enabled,
    staleTime: 0,
    networkMode: 'always',
  });
  return data;
};
