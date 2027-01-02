import { useLiveQuery } from '@tanstack/react-db';
import type { AnyRouter } from '@tanstack/react-router';
import { useEffect } from 'react';

import { collections } from '@colanode/ui/collections';
import { useRadar } from '@colanode/ui/contexts/radar';
import { useMetadata } from '@colanode/ui/hooks/use-metadata';
import { useQuery } from '@colanode/ui/hooks/use-query';
import { useSignedInAccounts } from '@colanode/ui/hooks/use-signed-in-accounts';
import type { ServerShell } from '@colanode/ui/window';

/**
 * Tells the desktop app around this page what its list of workspaces is to
 * show for this server, and goes where a person chose in that list.
 */
export const AppShell = ({ router }: { router: AnyRouter }) => {
  const shell = window.tsuzunowaShell;
  useEffect(
    () => shell?.onOpen?.((to) => void router.navigate({ href: to })),
    [shell, router]
  );
  return shell?.setWorkspaces ? <Workspaces shell={shell} /> : null;
};

const Workspaces = ({ shell }: { shell: ServerShell }) => {
  const accountIds = useSignedInAccounts().map(({ id }) => id);
  if (accountIds.length === 0) return <NoWorkspaces shell={shell} />;
  return <OwnWorkspaces shell={shell} accountIds={accountIds} />;
};

/** Nobody is signed in, and the list offers that. */
const NoWorkspaces = ({ shell }: { shell: ServerShell }) => {
  useEffect(() => shell.setWorkspaces?.(null, false, null), [shell]);
  return null;
};

const OwnWorkspaces = ({
  shell,
  accountIds,
}: {
  shell: ServerShell;
  accountIds: string[];
}) => {
  const accountId = accountIds[0]!;
  const radar = useRadar();
  const [open] = useMetadata<string>('app', 'workspace');
  const { data } = useQuery(
    { type: 'creation.capability', accountId, detail: true },
    { retry: false }
  );
  const personal = typeof data === 'object' ? data.personalWorkspace : null;
  const canCreate =
    data === true ||
    (typeof data === 'object' && data.createWorkspace) ||
    (!!personal && personal.used < personal.limit);
  const { data: workspaces } = useLiveQuery((q) =>
    q.from({ workspaces: collections.workspaces }).select(({ workspaces }) => ({
      userId: workspaces.userId,
      id: workspaces.workspaceId,
      name: workspaces.name,
      accountId: workspaces.accountId,
      localAvailable: workspaces.localAvailable,
    }))
  );
  const said = JSON.stringify(
    workspaces.flatMap(({ userId, id, name, accountId, localAvailable }) => {
      // Those of an account whose session is over stay on the device.
      if (localAvailable === false || !accountIds.includes(accountId))
        return [];
      const { hasUnread, unreadCount } = radar.getWorkspaceState(userId).state;
      return { userId, id, name, hasUnread, unread: unreadCount };
    })
  );
  useEffect(
    () => shell.setWorkspaces?.(JSON.parse(said), canCreate, open ?? null),
    [shell, said, canCreate, open]
  );
  return null;
};
