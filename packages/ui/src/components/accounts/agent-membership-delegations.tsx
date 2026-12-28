import { useState } from 'react';

import { getWorkspaceRoleName, type WorkspaceRole } from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import { Input } from '@colanode/ui/components/ui/input';
import { useMutation } from '@colanode/ui/hooks/use-mutation';
import { useQuery } from '@colanode/ui/hooks/use-query';

export const AgentMembershipDelegations = ({
  accountId,
}: {
  accountId: string;
}) => {
  const [email, setEmail] = useState('');
  const [search, setSearch] = useState('');
  const [workspaceId, setWorkspaceId] = useState('');
  const [managedIds, setManagedIds] = useState<string[]>([]);
  const [message, setMessage] = useState<string>();
  const [error, setError] = useState<string>();
  const { mutate, isPending } = useMutation();
  const query = useQuery(
    { type: 'agent.keys', operation: 'membership-delegations', accountId },
    { retry: false }
  );
  const grants =
    query.data?.operation === 'membership-delegations'
      ? query.data.delegations
      : [];
  const lookup = useQuery(
    {
      type: 'agent.keys',
      operation: 'membership-target',
      accountId,
      email: search,
    },
    { enabled: !!search, retry: false }
  );
  const memberships =
    lookup.data?.operation === 'membership-target'
      ? lookup.data.memberships
      : [];
  const selected = memberships.find(
    (member) => member.workspace_id === workspaceId
  );
  const managedQuery = useQuery(
    {
      type: 'agent.keys',
      operation: 'membership-managed-spaces',
      accountId,
      workspaceId,
    },
    { enabled: !!selected, retry: false }
  );
  const managedSpaces =
    managedQuery.data?.operation === 'membership-managed-spaces'
      ? managedQuery.data.spaces
      : [];
  const change = (
    target: string,
    workspace: string,
    enabled: boolean,
    managedSpaceIds?: string[]
  ) => {
    setMessage(undefined);
    setError(undefined);
    void mutate({
      input: {
        type: 'agent.key',
        action: 'membership-delegation',
        accountId,
        targetAccountId: target,
        workspaceId: workspace,
        enabled,
        managedSpaceIds,
      },
      onSuccess: () => {
        setMessage(
          enabled
            ? 'Membership management granted.'
            : 'Membership management revoked.'
        );
        void query.refetch();
      },
      onError: ({ message }) => setError(message),
    });
  };
  return (
    <section className="space-y-4 border-b pb-6">
      <h3 className="text-xl font-semibold">Agent membership administration</h3>
      <p className="text-sm text-muted-foreground">
        Grant an active Workspace member the ability to issue a separate
        invitation and membership management key. Account approval and content
        access remain governed by their own permissions.
      </p>
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          setWorkspaceId('');
          setManagedIds([]);
          setSearch(email.trim());
        }}
      >
        <label className="block space-y-1 text-sm">
          Member email
          <Input
            required
            type="email"
            value={email}
            onChange={(event) => {
              setEmail(event.target.value);
              setSearch('');
              setWorkspaceId('');
              setManagedIds([]);
            }}
          />
        </label>
        <Button variant="outline" disabled={lookup.isFetching} type="submit">
          Find member
        </Button>
      </form>
      {lookup.isError && (
        <p role="alert">Could not find account memberships.</p>
      )}
      {search && lookup.isSuccess && memberships.length === 0 && (
        <p role="status">No active Workspace memberships found.</p>
      )}
      {memberships.length > 0 && (
        <div className="space-y-3">
          <p className="font-medium">{memberships[0]?.account_name}</p>
          <label className="block space-y-1 text-sm">
            Workspace
            <select
              value={workspaceId}
              onChange={(event) => {
                const id = event.target.value;
                setWorkspaceId(id);
                setManagedIds(
                  grants.find(
                    (grant) =>
                      grant.account_id === memberships[0]?.account_id &&
                      grant.workspace_id === id
                  )?.managed_space_ids ?? []
                );
              }}
              className="block rounded border bg-background p-2 text-sm"
            >
              <option value="">Select a Workspace</option>
              {memberships.map((member) => (
                <option value={member.workspace_id} key={member.workspace_id}>
                  {member.workspace_name} ·{' '}
                  {getWorkspaceRoleName(member.role as WorkspaceRole)}
                </option>
              ))}
            </select>
          </label>
          {selected && (
            <fieldset className="space-y-2 rounded border p-3">
              <legend className="text-sm font-medium">
                Space membership management
              </legend>
              <p className="text-xs text-muted-foreground">
                The manager can administer a Space only with direct Space admin
                rights or an explicit selection here. Selected Spaces do not
                grant content access to the manager.
              </p>
              {managedQuery.isFetching && (
                <p className="text-sm">Loading Spaces…</p>
              )}
              {managedQuery.isError && (
                <p role="alert">Could not load Spaces.</p>
              )}
              {managedQuery.isSuccess && managedSpaces.length === 0 && (
                <p className="text-sm">No Spaces.</p>
              )}
              {managedSpaces.map((space) => (
                <label
                  className="flex gap-2 items-center text-sm"
                  key={space.id}
                >
                  <input
                    type="checkbox"
                    checked={managedIds.includes(space.id)}
                    onChange={(event) =>
                      setManagedIds((ids) =>
                        event.target.checked
                          ? [...ids, space.id]
                          : ids.filter((id) => id !== space.id)
                      )
                    }
                  />
                  {space.name}
                </label>
              ))}
            </fieldset>
          )}
          <Button
            disabled={isPending || !selected || !managedQuery.isSuccess}
            type="button"
            onClick={() =>
              selected &&
              change(
                selected.account_id,
                selected.workspace_id,
                true,
                managedSpaces
                  .filter((space) => managedIds.includes(space.id))
                  .map((space) => space.id)
              )
            }
          >
            Grant membership management
          </Button>
        </div>
      )}
      {query.isError && (
        <p role="alert">Could not load membership delegations.</p>
      )}
      {message && <p role="status">{message}</p>}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {grants.map((grant) => (
        <div
          className="flex flex-wrap items-center justify-between gap-3 border-b py-2"
          key={`${grant.account_id}:${grant.workspace_id}`}
        >
          <div className="space-y-1 text-sm">
            <p className="font-medium">
              {grant.account_name} · {grant.workspace_name}
            </p>
            <p className="text-xs text-muted-foreground">
              {grant.account_id} · {grant.workspace_id}
            </p>
            <p>{grant.enabled ? 'Enabled' : 'Revoked'}</p>
            <p className="text-xs text-muted-foreground">
              Explicit Space grants: {grant.managed_space_ids.length}
            </p>
            <p className="text-xs text-muted-foreground">
              Changed {new Date(grant.changed_at).toLocaleString()} by{' '}
              {grant.changed_by}
            </p>
          </div>
          <Button
            variant="outline"
            disabled={isPending}
            onClick={() =>
              change(grant.account_id, grant.workspace_id, !grant.enabled)
            }
          >
            {grant.enabled ? 'Revoke' : 'Grant again'}
          </Button>
        </div>
      ))}
    </section>
  );
};
