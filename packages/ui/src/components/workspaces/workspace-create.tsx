import { eq, useLiveQuery } from '@tanstack/react-db';
import { useRouter } from '@tanstack/react-router';
import { useState } from 'react';
import { toast } from 'sonner';

import type { WorkspaceKind } from '@colanode/core';
import { collections } from '@colanode/ui/collections';
import { WorkspaceCreationManagement } from '@colanode/ui/components/accounts/workspace-creation-management';
import { Button } from '@colanode/ui/components/ui/button';
import { WorkspaceForm } from '@colanode/ui/components/workspaces/workspace-form';
import {
  DeviceWorkspaceCreate,
  type WorkspacePlace,
  WorkspacePlaceChoice,
} from '@colanode/ui/components/workspaces/workspace-place';
import { WorkspaceRequest } from '@colanode/ui/components/workspaces/workspace-request';
import { useMutation } from '@colanode/ui/hooks/use-mutation';
import { useQuery } from '@colanode/ui/hooks/use-query';
import { isInDesktopApp } from '@colanode/ui/lib/desktop-app';
import { deviceWorkspace } from '@colanode/ui/lib/workspace-names';

interface WorkspaceCreateProps {
  accountId: string;
}

export const WorkspaceCreate = ({ accountId }: WorkspaceCreateProps) => {
  const router = useRouter();
  const { mutate, isPending } = useMutation();
  const [selectedPlace, setSelectedPlace] = useState<WorkspacePlace>();
  const [selectedKind, setSelectedKind] = useState<WorkspaceKind>();
  const capability = useQuery(
    { type: 'creation.capability', accountId, detail: true },
    { retry: false }
  );

  const server = useLiveQuery(
    (q) =>
      q
        .from({ accounts: collections.accounts })
        .innerJoin({ servers: collections.servers }, ({ accounts, servers }) =>
          eq(accounts.server, servers.domain)
        )
        .where(({ accounts }) => eq(accounts.id, accountId))
        .select(({ servers }) => ({
          domain: servers.domain,
          attributes: servers.attributes,
        }))
        .findOne(),
    [accountId]
  ).data;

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
  const canAsk = policy?.requestWorkspace === true;
  const personal = policy?.personalWorkspace;
  const canCreatePersonal =
    personal !== undefined && personal.used < personal.limit;
  const kind =
    (canCreateTeam && (selectedKind !== 'personal' || !canCreatePersonal)) ||
    (canAsk && selectedKind === 'team')
      ? 'team'
      : 'personal';

  const canCreate = canCreateTeam || canCreatePersonal;
  // A page cannot find out whether the app is there. Where nobody hands it
  // out, a button for it would most likely do nothing.
  const appUrl = server?.attributes.desktopApp?.url;
  const offersDevice = isInDesktopApp() || appUrl !== undefined;
  const place = !offersDevice
    ? 'server'
    : (selectedPlace ?? (canCreate ? 'server' : 'device'));
  const choice = offersDevice && (
    <WorkspacePlaceChoice
      place={place}
      onChange={setSelectedPlace}
      server={server?.domain ?? ''}
      needsApproval={!canCreate && canAsk}
    />
  );
  const deviceCreate = (
    <DeviceWorkspaceCreate appUrl={appUrl} onCancel={handleCancel} />
  );

  // Without a workspace there is no other place to do it.
  const signOut = workspaces.length === 0 && (
    <Button
      variant="outline"
      disabled={isPending}
      onClick={() =>
        mutate({
          input: { type: 'account.logout', accountId },
          onSuccess: () => void router.navigate({ to: '/', replace: true }),
          onError: (error) => toast.error(error.message),
        })
      }
    >
      Sign out
    </Button>
  );

  if (!canCreate) {
    const isJoined = workspaces.length > 0;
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
        ) : isJoined ? (
          <>
            <h1 className="text-2xl font-semibold">New workspace</h1>
            {choice}
            {place === 'device' ? (
              deviceCreate
            ) : (
              <>
                {personal && (
                  <p className="text-sm text-muted-foreground">
                    Personal workspaces used: {personal.used} of{' '}
                    {personal.limit}
                  </p>
                )}
                <WorkspaceRequest
                  accountId={accountId}
                  onCancel={handleCancel}
                />
              </>
            )}
          </>
        ) : (
          <>
            <h1 className="text-2xl font-semibold">
              Waiting for a workspace invitation
            </h1>
            <p>
              Ask your administrator to invite this account, then open the
              invitation link to join.
              {canAsk && ' Or ask here for a new workspace.'}
            </p>
            {canAsk && <WorkspaceRequest accountId={accountId} />}
            {signOut}
            {offersDevice && (
              <section className="space-y-3 border-t pt-4">
                <h2 className="font-semibold">{deviceWorkspace.one}</h2>
                <p className="text-sm">
                  You need no invitation for one that only you can open, and
                  only on this device.
                </p>
                {deviceCreate}
              </section>
            )}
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
              {offersDevice ? 'New workspace' : 'Setup your workspace'}
            </h1>
          </div>
          {choice && <div className="mb-5">{choice}</div>}
          {place === 'server' && personal && (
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
                  <option value="team" disabled={!canCreateTeam && !canAsk}>
                    Team
                  </option>
                </select>
              </label>
              <p className="text-sm text-muted-foreground">
                Personal workspaces used: {personal.used} of {personal.limit}
              </p>
            </fieldset>
          )}
          {place === 'device' ? (
            deviceCreate
          ) : kind === 'team' && !canCreateTeam ? (
            <div className="mx-auto max-w-xl px-6">
              <WorkspaceRequest accountId={accountId} onCancel={handleCancel} />
            </div>
          ) : (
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
          )}
          {signOut && (
            <div className="mx-auto max-w-xl px-6 py-4">{signOut}</div>
          )}
          <WorkspaceCreationManagement
            accountId={accountId}
            onOwnGrantChanged={() => void capability.refetch()}
          />
        </div>
      </div>
    </div>
  );
};
