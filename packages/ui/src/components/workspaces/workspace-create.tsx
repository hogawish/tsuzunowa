import { eq, useLiveQuery } from '@tanstack/react-db';
import { useRouter } from '@tanstack/react-router';
import { useState } from 'react';
import { toast } from 'sonner';

import type { WorkspaceKind } from '@colanode/core';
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
  const [selectedKind, setSelectedKind] = useState<WorkspaceKind>();
  const capability = useQuery(
    { type: 'creation.capability', accountId, detail: true },
    { retry: false }
  );

  const workspacesQuery = useLiveQuery(
    (q) =>
      q
        .from({ workspaces: collections.workspaces })
        .where(({ workspaces }) => eq(workspaces.accountId, accountId))
        .select(({ workspaces }) => ({
          userId: workspaces.userId,
          localAvailable: workspaces.localAvailable,
        })),
    [accountId]
  );

  const workspaces = (workspacesQuery.data ?? []).filter(
    (workspace) => workspace.localAvailable !== false
  );
  const handleCancel = router.history.canGoBack()
    ? () => router.history.back()
    : workspaces.length > 0
      ? () =>
          router.navigate({
            to: '/workspace/$userId',
            params: { userId: workspaces[0]!.userId },
          })
      : undefined;

  const policy =
    typeof capability.data === 'object' ? capability.data : undefined;
  const canCreateTeam = policy?.createWorkspace ?? capability.data === true;
  const personal = policy?.personalWorkspace;
  const canCreatePersonal =
    personal !== undefined && personal.used < personal.limit;
  const kind =
    canCreateTeam && (selectedKind !== 'personal' || !canCreatePersonal)
      ? 'team'
      : 'personal';

  if (!canCreateTeam && !canCreatePersonal) {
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
              {personal
                ? `Personal workspaces used: ${personal.used} of ${personal.limit}. Contact your server administrator if you need a team workspace.`
                : 'Contact your server administrator if you need a new workspace.'}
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
          {personal && (
            <fieldset className="mx-auto mb-5 max-w-xl space-y-2 px-6">
              <label className="flex items-center gap-2 text-sm">
                Workspace type
                <select
                  className="rounded-md border bg-background px-3 py-2"
                  value={kind}
                  onChange={(event) =>
                    setSelectedKind(
                      event.target.value === 'personal' ? 'personal' : 'team'
                    )
                  }
                >
                  <option value="personal" disabled={!canCreatePersonal}>
                    Personal
                  </option>
                  <option value="team" disabled={!canCreateTeam}>
                    Team
                  </option>
                </select>
              </label>
              <p className="text-sm text-muted-foreground">
                Personal workspaces used: {personal.used} of {personal.limit}
              </p>
            </fieldset>
          )}
          <WorkspaceForm
            onSubmit={(values) => {
              mutate({
                input: {
                  type: 'workspace.create',
                  kind: personal ? kind : undefined,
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
                  void capability.refetch();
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
