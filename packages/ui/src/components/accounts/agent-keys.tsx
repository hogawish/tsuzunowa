import { useState } from 'react';

import type {
  AgentKey,
  AgentKeyAudience,
  ManagementKey,
} from '@colanode/client/queries';
import { Button } from '@colanode/ui/components/ui/button';
import { Input } from '@colanode/ui/components/ui/input';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useMutation } from '@colanode/ui/hooks/use-mutation';
import { useQuery } from '@colanode/ui/hooks/use-query';

const localDateTime = (value: string) => {
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 16);
};
const purposeNames: Record<ManagementKey['purpose'], string> = {
  access: 'Access management',
  membership: 'Membership',
  'backup-status': 'Backup status only',
};

const inactive = (key: AgentKey) =>
  !!key.revoked_at || new Date(key.expires_at) <= new Date();

export const OwnAgentKeys = () => {
  const { accountId, workspaceId } = useWorkspace();
  const [editing, setEditing] = useState<AgentKey>();
  const [issuedToken, setIssuedToken] = useState<string>();
  const { mutate } = useMutation();
  const [claimError, setClaimError] = useState<string>();
  const query = useQuery(
    { type: 'agent.keys', operation: 'list', audience: 'own', accountId },
    { retry: false, gcTime: 0 }
  );
  const keys = query.data?.operation === 'list' ? query.data.keys : [];
  return (
    <section className="space-y-4 border-t pt-6">
      <h2 className="text-xl font-semibold">Agent API keys</h2>
      <p className="text-sm text-muted-foreground">
        Issue a key for selected Spaces in the current Workspace. Each request
        also requires your current access to the target.
      </p>
      {issuedToken && (
        <div className="space-y-2 rounded-md border p-3" role="status">
          <p className="font-medium">
            Copy this key now. It is displayed only after issuance.
          </p>
          <Input readOnly value={issuedToken} aria-label="New Agent API key" />
          <div className="flex gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => void navigator.clipboard.writeText(issuedToken)}
            >
              Copy key
            </Button>
            <Button
              type="button"
              variant="ghost"
              onClick={() => setIssuedToken(undefined)}
            >
              Dismiss
            </Button>
          </div>
        </div>
      )}
      <AgentKeyForm
        key={editing?.id ?? workspaceId}
        accountId={accountId}
        workspaceId={editing?.workspace_id ?? workspaceId}
        editing={editing}
        onCancel={() => setEditing(undefined)}
        onSaved={(token) => {
          setIssuedToken(token);
          setEditing(undefined);
          void query.refetch();
        }}
      />
      {claimError && <p role="alert">{claimError}</p>}
      {query.isError && <p role="alert">Could not load Agent keys.</p>}
      <AgentKeyList
        accountId={accountId}
        audience={{ audience: 'own' }}
        keys={keys}
        onClaim={(key) =>
          void mutate({
            input: {
              type: 'agent.key',
              action: 'claim',
              accountId,
              keyId: key.id,
            },
            onSuccess: (result) => {
              setIssuedToken(result.token);
              setClaimError(undefined);
              void query.refetch();
            },
            onError: ({ message }) => setClaimError(message),
          })
        }
        onEdit={setEditing}
        onRemoveCreatedWorkspace={(key, workspaceId) =>
          void mutate({
            input: {
              type: 'agent.key',
              action: 'revoke-created-workspace',
              accountId,
              keyId: key.id,
              workspaceId,
            },
            onSuccess: () => void query.refetch(),
            onError: ({ message }) => setClaimError(message),
          })
        }
        onChanged={() => void query.refetch()}
      />
    </section>
  );
};

const AgentKeyForm = ({
  accountId,
  workspaceId,
  editing,
  onCancel,
  onSaved,
}: {
  accountId: string;
  workspaceId: string;
  editing?: AgentKey;
  onCancel: () => void;
  onSaved: (token?: string) => void;
}) => {
  const [name, setName] = useState(editing?.name ?? '');
  const [expiry, setExpiry] = useState(
    localDateTime(
      editing?.expires_at ??
        new Date(Date.now() + 30 * 86_400_000).toISOString()
    )
  );
  const [scopes, setScopes] = useState<Record<string, 'read' | 'write'>>(
    editing?.scopes ?? {}
  );
  const [allowWorkspaceCreation, setAllowWorkspaceCreation] = useState(
    editing?.allow_workspace_creation ?? false
  );
  const [allowSpaceCreation, setAllowSpaceCreation] = useState(
    editing?.allow_space_creation ?? false
  );
  const [error, setError] = useState<string>();
  const { mutate, isPending } = useMutation();
  const eligible = useQuery(
    { type: 'agent.keys', operation: 'eligible', accountId, workspaceId },
    { retry: false }
  );
  const spaces =
    eligible.data?.operation === 'eligible' ? eligible.data.spaces : [];
  return (
    <form
      className="space-y-3 rounded-md border p-4"
      onSubmit={(event) => {
        event.preventDefault();
        setError(undefined);
        const selected = Object.fromEntries(
          spaces
            .filter(
              (space) =>
                scopes[space.id] &&
                (scopes[space.id] !== 'write' || space.write)
            )
            .map((space) => [space.id, scopes[space.id]!])
        );
        if (Object.keys(selected).length === 0) {
          setError('Choose at least one Space.');
          return;
        }
        const details = {
          name,
          scopes: selected,
          expiresAt: new Date(expiry).toISOString(),
          allowWorkspaceCreation,
          allowSpaceCreation,
        };
        if (editing) {
          void mutate({
            input: {
              type: 'agent.key',
              accountId,
              action: 'update',
              keyId: editing.id,
              ...details,
            },
            onSuccess: () => onSaved(),
            onError: ({ message }) => setError(message),
          });
        } else {
          void mutate({
            input: {
              type: 'agent.key',
              accountId,
              action: 'create',
              workspaceId,
              ...details,
            },
            onSuccess: (result) => {
              setName('');
              setScopes({});
              onSaved(result.token);
            },
            onError: ({ message }) => setError(message),
          });
        }
      }}
    >
      <h3 className="font-medium">
        {editing ? 'Edit Agent key' : 'Create Agent key'}
      </h3>
      <label className="block space-y-1 text-sm">
        Name
        <Input
          required
          maxLength={120}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      <label className="block space-y-1 text-sm">
        Expires at
        <Input
          required
          type="datetime-local"
          value={expiry}
          onChange={(e) => setExpiry(e.target.value)}
        />
      </label>
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">Creation permissions</legend>
        <label className="flex gap-2 items-center text-sm">
          <input
            type="checkbox"
            checked={allowWorkspaceCreation}
            onChange={(e) => setAllowWorkspaceCreation(e.target.checked)}
          />{' '}
          Create Workspaces
        </label>
        <label className="flex gap-2 items-center text-sm">
          <input
            type="checkbox"
            checked={allowSpaceCreation}
            onChange={(e) => setAllowSpaceCreation(e.target.checked)}
          />{' '}
          Create Spaces in permitted Workspaces
        </label>
        <p className="text-xs text-muted-foreground">
          The server's account creation policy still applies. A key receives
          access to the Home and Spaces it creates, not existing unrelated
          Spaces.
        </p>
      </fieldset>
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">Allowed Spaces</legend>
        {spaces.map((space) => (
          <label
            key={space.id}
            className="flex items-center justify-between gap-3 rounded border px-3 py-2 text-sm"
          >
            <span>{space.name}</span>
            <select
              className="rounded border bg-background p-1"
              aria-label={space.name + ' access'}
              value={scopes[space.id] ?? ''}
              onChange={(event) =>
                setScopes((current) => {
                  const next = { ...current };
                  const value = event.target.value;
                  if (value === 'read' || value === 'write')
                    next[space.id] = value;
                  else delete next[space.id];
                  return next;
                })
              }
            >
              <option value="">No access</option>
              <option value="read">Read</option>
              {space.write && <option value="write">Read &amp; write</option>}
            </select>
          </label>
        ))}
        {eligible.isError && (
          <p role="alert" className="text-sm">
            Could not load eligible Spaces.
          </p>
        )}
        {!eligible.isError && !eligible.isFetching && !spaces.length && (
          <p className="text-sm">No eligible Spaces.</p>
        )}
      </fieldset>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button
          disabled={isPending || eligible.isFetching || eligible.isError}
          type="submit"
        >
          {editing ? 'Save changes' : 'Create key'}
        </Button>
        {editing && (
          <Button type="button" variant="outline" onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
};

const AgentKeyList = ({
  accountId,
  audience,
  keys,
  onChanged,
  onEdit,
  onClaim,
  onHistory,
  onRemoveCreatedWorkspace,
}: {
  accountId: string;
  audience: AgentKeyAudience;
  keys: AgentKey[];
  onChanged: () => void;
  onEdit?: (key: AgentKey) => void;
  onClaim?: (key: AgentKey) => void;
  onHistory?: (key: AgentKey) => void;
  onRemoveCreatedWorkspace?: (key: AgentKey, workspaceId: string) => void;
}) => {
  const { mutate, isPending } = useMutation();
  const [error, setError] = useState<string>();
  const [confirm, setConfirm] = useState<string>();
  return (
    <div className="space-y-2">
      {keys.map((key) => (
        <article key={key.id} className="space-y-2 rounded-md border p-3">
          <div className="flex justify-between gap-4">
            <div className="min-w-0 break-words">
              <p className="font-medium">{key.name}</p>
              <p className="text-xs text-muted-foreground">{key.id}</p>
              <p className="text-sm">
                {key.revoked_at
                  ? 'Revoked'
                  : inactive(key)
                    ? 'Expired'
                    : key.claimed_at
                      ? 'Active'
                      : 'Awaiting claim'}{' '}
                · Expires {new Date(key.expires_at).toLocaleString()}
              </p>
              <p className="text-xs">
                Workspace {key.workspace_id} · Account {key.account_id}
              </p>
              {key.primary_scope_revoked_at && !key.revoked_at && (
                <p className="text-sm text-muted-foreground">
                  Initial Workspace access revoked.
                </p>
              )}
              <p className="text-xs">
                Last used{' '}
                {key.last_used_at
                  ? new Date(key.last_used_at).toLocaleString()
                  : 'Never'}
              </p>
              <p className="text-xs">
                {key.allow_workspace_creation ? 'May create Workspaces. ' : ''}
                {key.allow_space_creation ? 'May create Spaces.' : ''}
              </p>
              <ul className="text-xs text-muted-foreground">
                {Object.entries(key.scopes).map(([id, mode]) => (
                  <li key={id}>
                    {id} · {mode === 'write' ? 'Read & write' : 'Read'}
                  </li>
                ))}
              </ul>
            </div>
            <div className="flex flex-col gap-2">
              {onClaim &&
                !key.claimed_at &&
                !key.primary_scope_revoked_at &&
                !inactive(key) && (
                  <Button type="button" onClick={() => onClaim(key)}>
                    Claim key
                  </Button>
                )}
              {onEdit && !key.primary_scope_revoked_at && !inactive(key) && (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => onEdit(key)}
                >
                  Edit
                </Button>
              )}
              {onHistory && (
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => onHistory(key)}
                >
                  History
                </Button>
              )}
              {!key.revoked_at && (
                <Button
                  type="button"
                  variant="outline"
                  disabled={isPending}
                  onClick={() => setConfirm(key.id)}
                >
                  Revoke
                </Button>
              )}
            </div>
          </div>
          {Object.entries(key.created_workspace_scopes).map(
            ([workspaceId, scopes]) => (
              <div
                key={workspaceId}
                className="rounded border p-2 text-xs space-y-1"
              >
                <p>Created Workspace {workspaceId}</p>
                <ul>
                  {Object.entries(scopes).map(([id, mode]) => (
                    <li key={id}>
                      {id} · {mode}
                    </li>
                  ))}
                </ul>
                {onRemoveCreatedWorkspace && !inactive(key) && (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => onRemoveCreatedWorkspace(key, workspaceId)}
                  >
                    Remove Workspace access
                  </Button>
                )}
              </div>
            )
          )}
          {confirm === key.id && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm">
                {audience.audience === 'workspace'
                  ? 'Revoke access to this Workspace?'
                  : 'Revoke this key permanently?'}
              </span>
              <Button
                type="button"
                variant="destructive"
                disabled={isPending}
                onClick={() => {
                  setError(undefined);
                  void mutate({
                    input: {
                      type: 'agent.key',
                      accountId,
                      action: 'revoke',
                      keyId: key.id,
                      ...audience,
                    },
                    onSuccess: () => {
                      setConfirm(undefined);
                      onChanged();
                    },
                    onError: ({ message }) => setError(message),
                  });
                }}
              >
                Confirm revoke
              </Button>
              <Button
                type="button"
                variant="ghost"
                onClick={() => setConfirm(undefined)}
              >
                Cancel
              </Button>
            </div>
          )}
        </article>
      ))}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
    </div>
  );
};

export const WorkspaceAgentKeys = () => {
  const { accountId, workspaceId } = useWorkspace();
  const audience = { audience: 'workspace', workspaceId } as const;
  const keys = useQuery(
    { type: 'agent.keys', operation: 'list', accountId, ...audience },
    { retry: false }
  );
  const policy = useQuery(
    { type: 'agent.keys', operation: 'policy', accountId, workspaceId },
    { retry: false }
  );
  const { mutate, isPending } = useMutation();
  const [error, setError] = useState<string>();
  const enabled =
    policy.data?.operation === 'policy' ? policy.data.enabled : undefined;
  return (
    <section className="space-y-3 border-t pt-6">
      <h2 className="text-xl font-semibold">Agent access</h2>
      {enabled !== undefined && (
        <div className="flex items-center justify-between gap-2">
          <p>
            Agent keys are {enabled ? 'enabled' : 'disabled'} for this
            Workspace.
          </p>
          <Button
            variant="outline"
            disabled={isPending}
            onClick={() => {
              void mutate({
                input: {
                  type: 'agent.key',
                  action: 'policy',
                  accountId,
                  workspaceId,
                  enabled: !enabled,
                },
                onSuccess: () => {
                  setError(undefined);
                  void policy.refetch();
                },
                onError: ({ message }) => setError(message),
              });
            }}
          >
            {enabled ? 'Disable Agent access' : 'Enable Agent access'}
          </Button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      {keys.isError && <p role="alert">Could not load Workspace Agent keys.</p>}
      <AgentKeyList
        accountId={accountId}
        audience={audience}
        keys={keys.data?.operation === 'list' ? keys.data.keys : []}
        onChanged={() => void keys.refetch()}
      />
      <AdminManagementKeys accountId={accountId} audience={audience} />
    </section>
  );
};

export const ServerAgentKeys = ({ accountId }: { accountId: string }) => {
  const [after, setAfter] = useState<string>();
  const [history, setHistory] = useState<AgentKey>();
  const query = useQuery(
    {
      type: 'agent.keys',
      operation: 'list',
      accountId,
      audience: 'server',
      after,
    },
    { retry: false, gcTime: 0 }
  );
  if (query.isError || query.data?.operation !== 'list') return null;
  const keys = query.data.keys;
  return (
    <section className="space-y-3">
      <h3 className="text-lg font-semibold">Agent key activity</h3>
      <p className="text-sm text-muted-foreground">
        Review issuance, expiry, scope and recent use. Key secrets are available
        only to the issuing account at creation.
      </p>
      <AgentKeyList
        accountId={accountId}
        audience={{ audience: 'server' }}
        keys={keys}
        onHistory={setHistory}
        onChanged={() => void query.refetch()}
      />
      <div className="flex gap-2">
        {after && (
          <Button variant="outline" onClick={() => setAfter(undefined)}>
            First page
          </Button>
        )}
        {keys.length === 100 && (
          <Button variant="outline" onClick={() => setAfter(keys.at(-1)?.id)}>
            Next page
          </Button>
        )}
      </div>
      {history && (
        <AgentKeyHistory
          key={history.id}
          accountId={accountId}
          agentKey={history}
          onClose={() => setHistory(undefined)}
        />
      )}
    </section>
  );
};

const AgentKeyHistory = ({
  accountId,
  agentKey,
  onClose,
}: {
  accountId: string;
  agentKey: AgentKey;
  onClose: () => void;
}) => {
  const query = useQuery(
    { type: 'agent.keys', operation: 'events', accountId, keyId: agentKey.id },
    { retry: false, gcTime: 0 }
  );
  return (
    <div className="space-y-2 rounded-md border p-3">
      <div className="flex justify-between">
        <h4 className="font-medium">{agentKey.name} activity</h4>
        <Button variant="ghost" onClick={onClose}>
          Close
        </Button>
      </div>
      {query.isError && <p role="alert">Could not load activity.</p>}
      <ul className="space-y-1 text-sm">
        {query.data?.operation === 'events' &&
          query.data.events.map((event) => (
            <li key={event.id}>
              {new Date(event.created_at).toLocaleString()} · {event.action} ·{' '}
              {event.actor_account_id}
            </li>
          ))}
      </ul>
    </div>
  );
};
type ManagementScope = 'workspace' | 'server' | 'membership' | 'backup-status';

export const OwnManagementKeys = () => {
  const { accountId, workspaceId } = useWorkspace();
  const capability = useQuery(
    {
      type: 'agent.keys',
      operation: 'management-capability',
      accountId,
      workspaceId,
    },
    { retry: false }
  );
  const list = useQuery(
    { type: 'agent.keys', operation: 'management', audience: 'own', accountId },
    { retry: false, gcTime: 0 }
  );
  const { mutate, isPending } = useMutation();
  const [scope, setScope] = useState<ManagementScope>('workspace');
  const [name, setName] = useState('');
  const [expiry, setExpiry] = useState(
    localDateTime(new Date(Date.now() + 7 * 86_400_000).toISOString())
  );
  const [token, setToken] = useState<string>();
  const [error, setError] = useState<string>();
  const [confirm, setConfirm] = useState<string>();
  const caps =
    capability.data?.operation === 'management-capability'
      ? capability.data
      : undefined;
  const keys = list.data?.operation === 'management' ? list.data.keys : [];
  if (!caps?.workspace && !caps?.server && !caps?.membership && !keys.length)
    return null;
  const selectedScope =
    (scope === 'membership' && caps?.membership) ||
    (scope === 'workspace' && caps?.workspace) ||
    (scope === 'server' && caps?.server) ||
    (scope === 'backup-status' && caps?.backups)
      ? scope
      : caps?.membership
        ? 'membership'
        : caps?.workspace
          ? 'workspace'
          : 'server';
  return (
    <section className="space-y-3 border-t pt-6">
      <h2 className="text-xl font-semibold">
        Agent access management delegation
      </h2>
      <p className="text-sm text-muted-foreground">
        A management key can manage membership and Agent key grants within its
        delegated authority. It cannot read or edit content. A target account
        must claim its own issued content key.
      </p>
      {caps && (caps.workspace || caps.server || caps.membership) && (
        <form
          className="space-y-3 rounded-md border p-4"
          onSubmit={(event) => {
            event.preventDefault();
            setError(undefined);
            void mutate({
              input: {
                type: 'agent.key',
                action: 'management-create',
                accountId,
                workspaceId:
                  selectedScope === 'server' ||
                  selectedScope === 'backup-status'
                    ? null
                    : workspaceId,
                purpose:
                  selectedScope === 'membership' ||
                  selectedScope === 'backup-status'
                    ? selectedScope
                    : 'access',
                name,
                expiresAt: new Date(expiry).toISOString(),
              },
              onSuccess: (result) => {
                setToken(result.token);
                setName('');
                void list.refetch();
              },
              onError: ({ message }) => setError(message),
            });
          }}
        >
          <label className="block space-y-1 text-sm">
            Name
            <Input
              required
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label className="block space-y-1 text-sm">
            Expires at
            <Input
              required
              type="datetime-local"
              value={expiry}
              onChange={(event) => setExpiry(event.target.value)}
            />
          </label>
          <label className="block space-y-1 text-sm">
            Management scope
            <select
              className="block rounded border bg-background p-2 text-sm"
              value={selectedScope}
              onChange={(event) =>
                setScope(event.target.value as ManagementScope)
              }
            >
              {caps.workspace && (
                <option value="workspace">Current Workspace</option>
              )}
              {caps.membership && (
                <option value="membership">
                  Current Workspace invitations and memberships
                </option>
              )}
              {caps.server && (
                <option value="server">Server administration</option>
              )}
              {caps.backups && (
                <option value="backup-status">Backup status only</option>
              )}
            </select>
          </label>
          <Button disabled={isPending} type="submit">
            Issue management key
          </Button>
        </form>
      )}
      {token && (
        <div className="space-y-2 rounded-md border p-3" role="status">
          <p>Copy this management key now.</p>
          <Input readOnly value={token} aria-label="New management key" />
          <div className="flex gap-2">
            <Button
              variant="outline"
              onClick={() => void navigator.clipboard.writeText(token)}
            >
              Copy key
            </Button>
            <Button variant="ghost" onClick={() => setToken(undefined)}>
              Dismiss
            </Button>
          </div>
        </div>
      )}
      {keys.map((key) => (
        <article key={key.id} className="space-y-2 rounded-md border p-3">
          <p className="font-medium">
            {key.name} · {key.workspace_id ?? 'Server administration'} ·{' '}
            {purposeNames[key.purpose]}
          </p>
          <p className="text-xs">
            {key.revoked_at
              ? 'Revoked'
              : 'Expires ' + new Date(key.expires_at).toLocaleString()}{' '}
            · Last used{' '}
            {key.last_used_at
              ? new Date(key.last_used_at).toLocaleString()
              : 'Never'}
          </p>
          {!key.revoked_at &&
            (confirm === key.id ? (
              <div className="flex gap-2">
                <Button
                  variant="destructive"
                  disabled={isPending}
                  onClick={() =>
                    void mutate({
                      input: {
                        type: 'agent.key',
                        action: 'management-revoke',
                        audience: 'own',
                        accountId,
                        keyId: key.id,
                      },
                      onSuccess: () => {
                        setConfirm(undefined);
                        setToken(undefined);
                        void list.refetch();
                      },
                      onError: ({ message }) => setError(message),
                    })
                  }
                >
                  Confirm revoke
                </Button>
                <Button variant="ghost" onClick={() => setConfirm(undefined)}>
                  Cancel
                </Button>
              </div>
            ) : (
              <Button variant="outline" onClick={() => setConfirm(key.id)}>
                Revoke
              </Button>
            ))}
        </article>
      ))}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
    </section>
  );
};
export const AdminManagementKeys = ({
  accountId,
  audience,
}: {
  accountId: string;
  audience: AgentKeyAudience;
}) => {
  const list = useQuery(
    { type: 'agent.keys', operation: 'management', accountId, ...audience },
    { retry: false, gcTime: 0 }
  );
  const { mutate, isPending } = useMutation();
  const [confirm, setConfirm] = useState<string>();
  const [error, setError] = useState<string>();
  if (list.isError)
    return <p role="alert">Could not load delegated management keys.</p>;
  const keys = list.data?.operation === 'management' ? list.data.keys : [];
  return (
    <section className="space-y-3">
      <h3 className="text-lg font-semibold">Delegated management keys</h3>
      {keys.map((key) => (
        <article key={key.id} className="space-y-2 rounded-md border p-3">
          <p className="font-medium">
            {key.name} · {purposeNames[key.purpose]}
          </p>
          <p className="text-xs">
            Account {key.account_id} ·{' '}
            {key.workspace_id ?? 'Server administration'}
          </p>
          <p className="text-xs">
            {key.revoked_at
              ? 'Revoked'
              : 'Expires ' + new Date(key.expires_at).toLocaleString()}{' '}
            · Last used{' '}
            {key.last_used_at
              ? new Date(key.last_used_at).toLocaleString()
              : 'Never'}
          </p>
          {!key.revoked_at &&
            (confirm === key.id ? (
              <div className="flex gap-2">
                <Button
                  variant="destructive"
                  disabled={isPending}
                  onClick={() =>
                    void mutate({
                      input: {
                        type: 'agent.key',
                        action: 'management-revoke',
                        accountId,
                        keyId: key.id,
                        ...audience,
                      },
                      onSuccess: () => {
                        setConfirm(undefined);
                        void list.refetch();
                      },
                      onError: ({ message }) => setError(message),
                    })
                  }
                >
                  Confirm revoke
                </Button>
                <Button variant="ghost" onClick={() => setConfirm(undefined)}>
                  Cancel
                </Button>
              </div>
            ) : (
              <Button variant="outline" onClick={() => setConfirm(key.id)}>
                Revoke
              </Button>
            ))}
        </article>
      ))}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
    </section>
  );
};
