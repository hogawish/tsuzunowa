import { Archive } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import { extractNodeRole } from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import type { NodeContextValue } from '@colanode/ui/contexts/node';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useArchivedContents } from '@colanode/ui/hooks/use-archived-contents';
import { setNodeArchived } from '@colanode/ui/lib/archive-node';

/** Says that this is archived, reads what it holds, and offers to restore. */
export const ArchivedNotice = ({
  data,
  archived,
}: {
  data: NodeContextValue;
  archived: NonNullable<NodeContextValue['archived']>;
}) => {
  const { userId, groupRoles, collections } = useWorkspace();
  const contents = useArchivedContents(userId, data.node.id, true);
  const [busy, setBusy] = useState(false);
  // What the context says is what one may do while it is archived.
  const canRestore = extractNodeRole(data.root, userId, groupRoles) === 'admin';
  const person = collections.users?.get(archived.by);
  const by = person?.customName || person?.name;

  const restore = async () => {
    setBusy(true);
    try {
      await setNodeArchived(userId, archived.id, false);
      toast.success(`Restored “${archived.name}”`);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : 'Could not restore this item.'
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="status"
      className="mb-4 flex flex-wrap items-center gap-2 rounded border p-2 text-sm text-muted-foreground"
    >
      <Archive className="size-4 shrink-0" />
      <p className="min-w-0 flex-1">
        {archived.id === data.node.id
          ? 'Archived'
          : `Archived with “${archived.name}”`}
        {` on ${new Date(archived.at).toLocaleDateString()}`}
        {by && ` by ${by}`} · read-only.{' '}
        {canRestore
          ? 'Restore it to edit it.'
          : 'Someone who manages this space can restore it.'}
        {contents === 'loading' && ' Loading what it holds…'}
        {contents === 'offline' &&
          ' Some of it is not on this device. It will show once you are connected.'}
      </p>
      {canRestore && (
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void restore()}
        >
          {busy ? 'Restoring…' : 'Restore'}
        </Button>
      )}
    </div>
  );
};
