import { eq, useLiveQuery } from '@tanstack/react-db';
import { useRouter } from '@tanstack/react-router';
import { toast } from 'sonner';

import { collections } from '@colanode/ui/collections';
import { WorkspaceCreationManagement } from '@colanode/ui/components/accounts/workspace-creation-management';
import { Button } from '@colanode/ui/components/ui/button';
import { WorkspaceForm } from '@colanode/ui/components/workspaces/workspace-form';
import { useMutation } from '@colanode/ui/hooks/use-mutation';
import { useQuery } from '@colanode/ui/hooks/use-query';

interface WorkspaceCreateProps {
  accountId: string;
}

export const WorkspaceCreate = ({ accountId }: WorkspaceCreateProps) => {
  const router = useRouter();
  const { mutate, isPending } = useMutation();
  const capability = useQuery(
    { type: 'creation.capability', accountId },
    { retry: false }
  );

  const workspacesQuery = useLiveQuery(
    (q) =>
      q
        .from({ workspaces: collections.workspaces })
        .where(({ workspaces }) => eq(workspaces.accountId, accountId))
        .select(({ workspaces }) => ({
          userId: workspaces.userId,
        })),
    [accountId]
  );

  const workspaces = workspacesQuery.data ?? [];
  const handleCancel = router.history.canGoBack()
    ? () => router.history.back()
    : workspaces.length > 0
      ? () =>
          router.navigate({
            to: '/workspace/$userId',
            params: { userId: workspaces[0]!.userId },
          })
      : undefined;

  if (capability.data !== true) {
    const joined = workspaces[0];
    return (
      <main className="mx-auto max-w-xl space-y-4 px-6 py-10">
        {capability.isPending ? (
          <p role="status">Checking workspace permissions…</p>
        ) : capability.isError ? (
          <>
            <p role="status">Could not check workspace creation permissions.</p>
            <Button variant="outline" onClick={() => void capability.refetch()}>
              Try again
            </Button>
          </>
        ) : joined ? (
          <>
            <h1 className="text-2xl font-semibold">
              Workspace creation is managed
            </h1>
            <p>
              Contact your server administrator if you need a new workspace.
            </p>
            <Button
              onClick={() =>
                router.navigate({
                  to: '/workspace/$userId',
                  params: { userId: joined.userId },
                })
              }
            >
              Open your workspace
            </Button>
          </>
        ) : (
          <>
            <h1 className="text-2xl font-semibold">
              Waiting for a workspace invitation
            </h1>
            <p>
              Ask your administrator to invite this account, then open the
              invitation link to join.
            </p>
            <Button
              variant="outline"
              disabled={isPending}
              onClick={() =>
                mutate({
                  input: { type: 'account.logout', accountId },
                  onSuccess: () =>
                    void router.navigate({ to: '/', replace: true }),
                  onError: (error) => toast.error(error.message),
                })
              }
            >
              Sign out
            </Button>
          </>
        )}
        <WorkspaceCreationManagement
          accountId={accountId}
          onOwnGrantChanged={() => void capability.refetch()}
        />
      </main>
    );
  }

  return (
    <div className="flex flex-row justify-center w-full">
      <div className="container flex flex-row justify-center">
        <div className="w-full max-w-[700px]">
          <div className="flex flex-row justify-center py-8">
            <h1 className="text-center text-4xl font-bold leading-tight tracking-tighter lg:leading-[1.1]">
              Setup your workspace
            </h1>
          </div>
          <WorkspaceForm
            onSubmit={(values) => {
              mutate({
                input: {
                  type: 'workspace.create',
                  name: values.name,
                  description: values.description,
                  accountId: accountId,
                  avatar: values.avatar ?? null,
                },
                onSuccess(output) {
                  router.navigate({
                    to: '/workspace/$userId',
                    params: { userId: output.userId },
                  });
                },
                onError(error) {
                  toast.error(error.message);
                },
              });
            }}
            isSaving={isPending}
            onCancel={handleCancel}
            saveText="Create"
          />
          <WorkspaceCreationManagement
            accountId={accountId}
            onOwnGrantChanged={() => void capability.refetch()}
          />
        </div>
      </div>
    </div>
  );
};
