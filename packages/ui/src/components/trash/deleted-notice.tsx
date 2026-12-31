import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Trash2 } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { toast } from 'sonner';

import { Button } from '@colanode/ui/components/ui/button';
import { useServer } from '@colanode/ui/contexts/server';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { readTrashed, restoreTrashed } from '@colanode/ui/lib/trash';

interface DeletedNoticeProps {
  nodeId: string;
  /** For something that was never there, or that this person cannot restore. */
  children: ReactNode;
  onRestore?: () => void;
}

/** In place of something that is gone, for whoever can restore it. */
export const DeletedNotice = (props: DeletedNoticeProps) =>
  useServer().attributes?.trashDays ? <Lookup {...props} /> : props.children;

const Lookup = ({ nodeId, children, onRestore }: DeletedNoticeProps) => {
  const { userId, collections } = useWorkspace();
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<'idle' | 'busy' | 'restored'>('idle');
  const { data } = useQuery({
    queryKey: ['trash', userId, 'item', nodeId],
    queryFn: () => readTrashed(userId, nodeId),
    retry: false,
    gcTime: 0,
  });
  if (!data) return children;

  const person = collections.users?.get(data.deletedBy);
  const by = person?.customName || person?.name;
  const restore = async () => {
    setStatus('busy');
    try {
      const { movedTo } = await restoreTrashed(userId, data.id);
      if (movedTo) toast.success(`Restored to “${movedTo.name || 'Untitled'}”`);
      setStatus('restored');
      onRestore?.();
      void queryClient.invalidateQueries({
        queryKey: ['trash', userId, ''],
      });
    } catch (error) {
      setStatus('idle');
      toast.error(
        error instanceof Error ? error.message : 'Could not restore this item.'
      );
    }
  };
  return (
    <div
      role="status"
      className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center"
    >
      <Trash2 className="size-10 text-muted-foreground" />
      <h1 className="text-2xl font-semibold tracking-tight">
        “{data.name || 'Untitled'}” was deleted
      </h1>
      <p className="text-sm text-muted-foreground">
        {new Date(data.deletedAt).toLocaleDateString(undefined, {
          month: 'short',
          day: 'numeric',
        })}
        {by && ` by ${by}`} · kept until{' '}
        {new Date(data.expiresAt).toLocaleDateString(undefined, {
          month: 'short',
          day: 'numeric',
        })}
      </p>
      <Button disabled={status !== 'idle'} onClick={() => void restore()}>
        {status === 'idle' ? 'Restore' : 'Restoring…'}
      </Button>
    </div>
  );
};
