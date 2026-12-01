import { useState } from 'react';

import type { GroupAction, WorkspaceGroup } from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import { Input } from '@colanode/ui/components/ui/input';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useQuery } from '@colanode/ui/hooks/use-query';

export const WorkspaceGroups = () => {
  const workspace = useWorkspace();
  const canManage = workspace.role === 'owner' || workspace.role === 'admin';
  const query = useQuery(
    { type: 'group.list', userId: workspace.userId },
    { enabled: canManage, retry: false }
  );
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const apply = async (action: GroupAction) => {
    setBusy(true);
    setError('');
    try {
      const result = await window.colanode.executeMutation({
        type: 'group.manage',
        userId: workspace.userId,
        ...action,
      });
      if (!result.success) throw Error(result.error.message);
      await query.refetch();
      if (action.action === 'create') setName('');
    } catch (error) {
      setError(
        error instanceof Error ? error.message : 'Could not update groups.'
      );
    } finally {
      setBusy(false);
    }
  };
  if (!canManage) return null;
  return (
    <section className="space-y-4" aria-label="Workspace groups">
      <div>
        <h2 className="text-2xl font-semibold">Groups</h2>
        <p className="text-sm text-muted-foreground">
          Manage teams once, then share Spaces and pages with them. Permissions
          from people and groups combine.
        </p>
      </div>
      <form
        className="flex gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (name.trim() && !busy && !query.isLoading)
            void apply({
              action: 'create',
              name: name.trim(),
              description: '',
            });
        }}
      >
        <Input
          aria-label="New group name"
          value={name}
          onChange={(event) => setName(event.target.value)}
          maxLength={120}
          disabled={busy}
        />
        <Button disabled={busy || query.isLoading || !name.trim()}>
          Create group
        </Button>
      </form>
      {(error || query.isError) && (
        <p role="alert" className="text-sm text-destructive">
          {error || 'Could not load groups.'}
        </p>
      )}
      {query.isLoading && <p>Loading groups…</p>}
      {query.data?.length === 0 && (
        <p className="text-sm text-muted-foreground">No groups yet.</p>
      )}
      {query.data?.map((group) => (
        <GroupEditor key={group.id} group={group} busy={busy} apply={apply} />
      ))}
    </section>
  );
};

const GroupEditor = ({
  group,
  busy,
  apply,
}: {
  group: WorkspaceGroup;
  busy: boolean;
  apply: (action: GroupAction) => Promise<void>;
}) => {
  const workspace = useWorkspace();
  const users = useQuery({ type: 'user.list', userId: workspace.userId });
  const [name, setName] = useState(group.name);
  const [description, setDescription] = useState(group.description);
  const [memberId, setMemberId] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const available = (users.data ?? []).filter(
    (user) =>
      user.role !== 'none' &&
      !group.members.some((member) => member.userId === user.id)
  );
  return (
    <article
      className="space-y-3 rounded-md border p-4"
      aria-label={`Group ${group.name}`}
    >
      <form
        className="space-y-2"
        onSubmit={(event) => {
          event.preventDefault();
          void apply({
            action: 'update',
            groupId: group.id,
            name,
            description,
          });
        }}
      >
        <Input
          aria-label={`Name for ${group.name}`}
          value={name}
          onChange={(event) => setName(event.target.value)}
          maxLength={120}
          disabled={busy}
        />
        <Input
          aria-label={`Description for ${group.name}`}
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          maxLength={1000}
          disabled={busy}
        />
        <Button size="sm" variant="outline" disabled={busy || !name.trim()}>
          Save group
        </Button>
      </form>
      <ul className="space-y-1">
        {group.members.map((member) => (
          <li
            className="flex items-center justify-between gap-2 text-sm"
            key={member.userId}
          >
            <span>{member.name}</span>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              aria-label={`Remove ${member.name} from ${group.name}`}
              onClick={() =>
                void apply({
                  action: 'member.remove',
                  groupId: group.id,
                  targetUserId: member.userId,
                })
              }
            >
              Remove
            </Button>
          </li>
        ))}
      </ul>
      <div className="flex gap-2">
        <select
          aria-label={`Add member to ${group.name}`}
          value={memberId}
          onChange={(event) => setMemberId(event.target.value)}
          disabled={busy}
          className="min-w-0 flex-1 rounded-md border bg-background p-2 text-sm"
        >
          <option value="">Choose a workspace member</option>
          {available.map((user) => (
            <option key={user.id} value={user.id}>
              {user.customName || user.name}
            </option>
          ))}
        </select>
        <Button
          size="sm"
          disabled={busy || !memberId}
          onClick={async () => {
            await apply({
              action: 'member.add',
              groupId: group.id,
              targetUserId: memberId,
            });
            setMemberId('');
          }}
        >
          Add member
        </Button>
      </div>
      {confirmDelete ? (
        <div className="flex items-center gap-2 text-sm">
          <span>Remove this group and its grants?</span>
          <Button
            size="sm"
            variant="destructive"
            disabled={busy}
            onClick={() => void apply({ action: 'delete', groupId: group.id })}
          >
            Confirm delete
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => setConfirmDelete(false)}
          >
            Cancel
          </Button>
        </div>
      ) : (
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => setConfirmDelete(true)}
        >
          Delete group
        </Button>
      )}
    </article>
  );
};
