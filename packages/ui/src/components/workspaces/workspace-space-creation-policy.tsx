import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { buildQueryKey } from '@colanode/client/queries';
import { Button } from '@colanode/ui/components/ui/button';
import { Separator } from '@colanode/ui/components/ui/separator';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useMutation } from '@colanode/ui/hooks/use-mutation';
import { useQuery } from '@colanode/ui/hooks/use-query';

export const WorkspaceSpaceCreationPolicy = () => {
  const { accountId, userId } = useWorkspace();
  const queryClient = useQueryClient();
  const query = useQuery(
    { type: 'workspace.space-creation-policy', userId },
    {
      retry: false,
    }
  );
  const { mutate, isPending } = useMutation();
  const [message, setMessage] = useState<{ success: boolean; text: string }>();
  const policy = query.data;

  if (query.isError) {
    return (
      <div className="flex items-center gap-3">
        <p role="status">Could not load the Space creation policy.</p>
        <Button
          type="button"
          variant="outline"
          onClick={() => void query.refetch()}
        >
          Try again
        </Button>
      </div>
    );
  }
  if (!policy) return null;

  const serverPolicyLabels = {
    members: 'members with the Collaborator role or higher',
    admins: 'workspace administrators',
    allowlist:
      'people on the server allowlist with the Collaborator role or higher',
  };
  const onlyAdmins = policy.adminsOnly || policy.serverPolicy === 'admins';

  return (
    <section
      className="space-y-3"
      aria-labelledby="workspace-space-creation-title"
    >
      <h2
        id="workspace-space-creation-title"
        className="text-2xl font-semibold tracking-tight"
      >
        Space creation
      </h2>
      <Separator />
      <p className="text-sm">
        The server allows {serverPolicyLabels[policy.serverPolicy]} to create
        Spaces.
      </p>
      {onlyAdmins && policy.serverPolicy !== 'admins' && (
        <p className="text-sm">
          This workspace further limits creation to administrators who meet the
          server policy.
        </p>
      )}
      <Button
        type="button"
        variant="outline"
        disabled={isPending || query.isFetching}
        onClick={() => {
          setMessage(undefined);
          mutate({
            input: {
              type: 'workspace.space-creation-policy.set',
              userId,
              adminsOnly: !policy.adminsOnly,
            },
            onSuccess() {
              void query.refetch();
              void queryClient.invalidateQueries({
                queryKey: [
                  buildQueryKey({
                    type: 'creation.capability',
                    accountId,
                    userId,
                  }),
                ],
              });
              setMessage({
                success: true,
                text: 'Space creation policy saved.',
              });
            },
            onError(error) {
              void query.refetch();
              setMessage({ success: false, text: error.message });
            },
          });
        }}
      >
        {policy.adminsOnly ? 'Use server policy' : 'Restrict to administrators'}
      </Button>
      {message && (
        <p role={message.success ? 'status' : 'alert'}>{message.text}</p>
      )}
    </section>
  );
};
