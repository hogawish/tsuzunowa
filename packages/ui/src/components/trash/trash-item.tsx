import {
  ChevronRight,
  Database,
  Ellipsis,
  File,
  FileText,
  Folder,
  Hash,
  LayoutGrid,
  Table2,
} from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import type { DeletedNode } from '@colanode/core';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@colanode/ui/components/ui/alert-dialog';
import { Button } from '@colanode/ui/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@colanode/ui/components/ui/dropdown-menu';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import {
  deleteForever,
  nameTrash,
  restoreTrashed,
} from '@colanode/ui/lib/trash';
import { cn } from '@colanode/ui/lib/utils';

const icons: Record<string, typeof File> = {
  space: LayoutGrid,
  page: FileText,
  database: Database,
  database_view: Table2,
  record: FileText,
  folder: Folder,
  channel: Hash,
};

const count = (value: number, name: string) =>
  `${value} ${name}${value === 1 ? '' : 's'}`;

const describe = (items: DeletedNode[], by: string | undefined) => {
  // The group goes once the oldest of it does.
  const { spaceName, deletedAt, expiresAt } = items.at(-1)!;
  const inside = items.reduce((sum, item) => sum + item.itemCount, 0);
  const date = new Date(deletedAt).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
  });
  const left = Math.ceil((Date.parse(expiresAt) - Date.now()) / 86_400_000);
  return [
    spaceName,
    by ? `${date} by ${by}` : date,
    inside > 0 && `with ${count(inside, 'item')}`,
    left > 0 ? `${count(left, 'day')} left` : 'about to be deleted',
  ]
    .filter(Boolean)
    .join(' · ');
};

type TrashGroupProps = {
  /** What was deleted together. */
  items: DeletedNode[];
  nameOf: Map<string, string>;
  /** More of it is still being read. */
  isLoading?: boolean;
  onChange: () => Promise<unknown>;
};

export const TrashGroup = ({
  items,
  nameOf,
  isLoading = false,
  onChange,
}: TrashGroupProps) => {
  const { userId } = useWorkspace();
  const [isOpen, setIsOpen] = useState(false);
  const [isConfirming, setIsConfirming] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const first = items[0]!;
  const name = nameTrash(items);
  const isGroup = items.length > 1;
  const Icon = icons[first.type] ?? File;

  /** One after another, so that what is done stays done if one fails. */
  const runAll = async <Result,>(
    label: string,
    run: (userId: string, nodeId: string) => Promise<Result>
  ): Promise<Result[] | null> => {
    const results: Result[] = [];
    try {
      for (const item of items) {
        setBusy(
          isGroup ? `${label} ${results.length + 1}/${items.length}` : label
        );
        results.push(await run(userId, item.id));
      }
      return results;
    } catch (error) {
      const reason =
        error instanceof Error ? error.message : 'Something went wrong.';
      toast.error(
        isGroup
          ? `${results.length} of ${items.length} done. ${reason}`
          : reason
      );
      return null;
    } finally {
      await onChange();
      setBusy(null);
    }
  };

  const restore = async () => {
    const results = await runAll('Restoring…', restoreTrashed);
    if (!results) return;
    const movedTo = results.find((result) => result.movedTo)?.movedTo;
    toast.success(
      movedTo
        ? `Restored to “${movedTo.name || 'Untitled'}”`
        : `Restored “${name}”`
    );
  };
  const remove = async () => {
    setIsConfirming(false);
    if (await runAll('Deleting…', deleteForever))
      toast.success(`Deleted “${name}” forever`);
  };

  return (
    <li className="py-2">
      <div className="flex items-start gap-2">
        {isGroup ? (
          <button
            type="button"
            aria-label={`${isOpen ? 'Collapse' : 'Expand'} ${name}`}
            aria-expanded={isOpen}
            className="mt-0.5 rounded-sm hover:bg-accent"
            onClick={() => setIsOpen(!isOpen)}
          >
            <ChevronRight className={cn('size-4', isOpen && 'rotate-90')} />
          </button>
        ) : (
          <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        )}
        <div className="min-w-0 flex-1 text-sm">
          <p className="break-words">
            {name}
            {first.type === 'space' && (
              <span className="text-muted-foreground"> (Space)</span>
            )}
          </p>
          <p className="text-xs text-muted-foreground">
            {describe(items, nameOf.get(first.deletedBy))}
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          aria-label={`Restore ${name}`}
          disabled={!!busy || isLoading}
          onClick={() => void restore()}
        >
          {busy ?? 'Restore'}
        </Button>
        {items.every((item) => item.canDeleteForever) ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                size="icon"
                variant="ghost"
                className="size-8"
                aria-label={`More for ${name}`}
                disabled={!!busy || isLoading}
              >
                <Ellipsis className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                className="text-destructive"
                onSelect={() => setIsConfirming(true)}
              >
                Delete forever
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <span className="size-8 shrink-0" />
        )}
      </div>
      {isGroup && isOpen && (
        <ul className="ml-6 divide-y">
          {items.map((item) => (
            <TrashGroup
              key={item.id}
              items={[item]}
              nameOf={nameOf}
              onChange={onChange}
            />
          ))}
        </ul>
      )}
      <AlertDialog open={isConfirming} onOpenChange={setIsConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete “{name}” forever?</AlertDialogTitle>
            <AlertDialogDescription>
              This cannot be undone. Server backups keep it until they expire.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <Button variant="destructive" onClick={() => void remove()}>
              Delete forever
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </li>
  );
};
