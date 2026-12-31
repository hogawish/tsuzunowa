// Modified in the Tsuzunowa fork.
import { useState } from 'react';

import {
  type GroupAction,
  type GroupRole,
  shareRoleNames,
} from '@colanode/core';
import { EverythingBelowAccess } from '@colanode/ui/components/pages/everything-below-access';
import { FolderPageAccess } from '@colanode/ui/components/pages/folder-page-access';
import { Button } from '@colanode/ui/components/ui/button';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useQuery } from '@colanode/ui/hooks/use-query';

export const GroupAccess = ({
  targetId,
  page = false,
}: {
  targetId: string;
  page?: boolean;
}) => {
  const workspace = useWorkspace();
  const target = workspace.collections.nodes.get(targetId);
  const query = useQuery(
    { type: 'group.target', userId: workspace.userId, targetId },
    { retry: false }
  );
  const [groupId, setGroupId] = useState('');
  const [role, setRole] = useState<GroupRole>('viewer');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const availableGroups =
    query.data?.groups.filter(
      (group) => !query.data.grants.some((grant) => grant.groupId === group.id)
    ) ?? [];
  const canAdd = !busy && availableGroups.some((group) => group.id === groupId);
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
      await query.refetch({ throwOnError: true });
      if (action.action === 'grant.set' && action.groupId === groupId)
        setGroupId('');
    } catch (error) {
      setError(
        error instanceof Error
          ? error.message
          : 'Could not update group access.'
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="space-y-2 border-t pt-3" aria-label="Group access">
      <h4 className="text-sm font-medium">Group access</h4>
      <p className="text-xs text-muted-foreground">
        These grants apply directly to this item. Groups with access to an
        ancestor may also have access here. Access combines with individual and
        inherited permissions. Removing a group grant does not remove other
        access.
      </p>
      {(query.isError || error) && (
        <p role="alert" className="text-sm text-destructive">
          {error || 'Could not load group access.'}
        </p>
      )}
      {query.data && !query.isError && (
        <>
          <ul className="space-y-2">
            {query.data.grants.map((grant) => (
              <li key={grant.groupId}>
                <div className="flex items-center gap-2 text-sm">
                  <span className="min-w-0 flex-1 truncate">{grant.name}</span>
                  <select
                    aria-label={`Access for ${grant.name}`}
                    value={grant.role}
                    disabled={busy}
                    onChange={(event) =>
                      void apply({
                        action: 'grant.set',
                        targetId,
                        groupId: grant.groupId,
                        role: event.target.value as GroupRole,
                      })
                    }
                    className="rounded border bg-background p-1"
                  >
                    <option value="viewer">{shareRoleNames.viewer}</option>
                    <option value="editor">{shareRoleNames.editor}</option>
                  </select>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    aria-label={`Remove access for group ${grant.name}`}
                    onClick={() =>
                      void apply({
                        action: 'grant.remove',
                        targetId,
                        groupId: grant.groupId,
                      })
                    }
                  >
                    Remove
                  </Button>
                </div>
                {page &&
                  (grant.seesSpace || grant.partialSync !== undefined) && (
                    <EverythingBelowAccess
                      name={grant.name}
                      pageName={
                        !grant.seesSpace && grant.partialSync !== undefined
                          ? target?.type === 'page'
                            ? target.name
                            : 'this page'
                          : undefined
                      }
                      role={grant.role}
                      enabled={
                        (grant.seesSpace && grant.includeEverything === true) ||
                        grant.partialSync === true
                      }
                      disabled={busy || query.isError || query.isFetching}
                      save={(includeEverything) =>
                        void apply({
                          action: 'grant.set',
                          targetId,
                          groupId: grant.groupId,
                          includeEverything,
                          ...(!grant.seesSpace &&
                            includeEverything && {
                              confirmPartialSync: grant.role,
                            }),
                        })
                      }
                    />
                  )}
                {page &&
                  !grant.seesSpace &&
                  grant.partialSync === undefined && (
                    <FolderPageAccess
                      key={JSON.stringify([
                        workspace.userId,
                        targetId,
                        grant.role,
                        grant.includeFolderDescendants,
                      ])}
                      pageId={targetId}
                      subject={{ kind: 'group', groupId: grant.groupId }}
                      name={grant.name}
                      enabled={grant.includeFolderDescendants === true}
                      disabled={busy || query.isError || query.isFetching}
                      save={(includeFolderDescendants, previewToken) =>
                        apply({
                          action: 'grant.set',
                          targetId,
                          groupId: grant.groupId,
                          includeFolderDescendants,
                          ...(previewToken ? { previewToken } : {}),
                        })
                      }
                    />
                  )}
              </li>
            ))}
          </ul>
          <form
            className="flex flex-wrap gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (canAdd)
                void apply({
                  action: 'grant.set',
                  targetId,
                  groupId,
                  role,
                  ...(page &&
                    query.data.offersEverything && { includeEverything: true }),
                });
            }}
          >
            <select
              aria-label="Group to share with"
              value={groupId}
              disabled={busy}
              onChange={(event) => setGroupId(event.target.value)}
              className="min-w-0 flex-1 basis-36 rounded border bg-background p-2 text-sm"
            >
              <option value="">Choose a group</option>
              {availableGroups.map((group) => (
                <option key={group.id} value={group.id}>
                  {group.name}
                </option>
              ))}
            </select>
            <select
              aria-label="New group access"
              value={role}
              disabled={busy}
              onChange={(event) => setRole(event.target.value as GroupRole)}
              className="rounded border bg-background p-2 text-sm"
            >
              <option value="viewer">{shareRoleNames.viewer}</option>
              <option value="editor">{shareRoleNames.editor}</option>
            </select>
            <Button size="sm" disabled={!canAdd}>
              Add group
            </Button>
          </form>
          {query.data.groups.length === 0 && (
            <p className="text-xs text-muted-foreground">
              Create groups in Workspace Settings first.
            </p>
          )}
        </>
      )}
    </section>
  );
};
