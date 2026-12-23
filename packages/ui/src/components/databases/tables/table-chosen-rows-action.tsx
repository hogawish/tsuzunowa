import { ListChecks } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import { Button } from '@colanode/ui/components/ui/button';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@colanode/ui/components/ui/popover';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useChosenRows } from '@colanode/ui/hooks/use-chosen-rows';

const rows = (count: number) => `${count} ${count === 1 ? 'row' : 'rows'}`;

/**
 * Narrows the view to the rows ticked in the table. It says beforehand that
 * everyone's view changes, and when the view already has chosen rows it asks
 * what to do with them, because replacing them cannot be taken back.
 */
export const TableChosenRowsAction = ({
  ids,
  disabled,
  onDone,
}: {
  ids: readonly string[];
  disabled: boolean;
  onDone: () => void;
}) => {
  const view = useDatabaseView();
  const { canEdit, isSaving, show } = useChosenRows();
  const [open, setOpen] = useState(false);

  const enabled = view.chosenRows?.enabled ?? false;
  const current = new Set(view.chosenRows?.ids);
  const added = ids.filter((id) => !current.has(id)).length;
  const dropped = current.size - (ids.length - added);
  // While the view is narrowed its table holds chosen rows only, so there is
  // nothing to add and the one thing left to do is to narrow it further.
  const canAdd = dropped > 0 && !(enabled && added === 0);
  const same = enabled && added === 0 && dropped === 0;

  const apply = async (mode: 'replace' | 'add') => {
    if (!(await show(ids, mode))) return;
    setOpen(false);
    onDone();
    toast.success('Chosen rows saved for this view.');
  };

  return (
    <Popover open={open} onOpenChange={(value) => !isSaving && setOpen(value)}>
      <PopoverTrigger asChild>
        <Button
          size="sm"
          variant="outline"
          disabled={disabled || !canEdit || isSaving || ids.length === 0}
        >
          <ListChecks className="size-4" />
          Show only selected
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        aria-label="Show only selected rows"
        aria-busy={isSaving}
        collisionPadding={8}
        className="flex w-80 max-w-[calc(100vw-1rem)] flex-col gap-3 p-3 text-sm"
      >
        <p>
          {same
            ? 'This view already shows only these rows.'
            : `This is saved in the view, so everyone using it will see only ${dropped > 0 ? 'the rows on its list' : 'these rows'}. No rows are deleted.`}
        </p>
        {dropped > 0 && (
          <p className="text-muted-foreground">
            {`This view already has a list of ${rows(current.size)}${enabled ? '' : ', turned off'}. Replacing it takes ${rows(dropped)} off the list.`}
          </p>
        )}
        {!same && (
          <div className="flex flex-wrap gap-2">
            {canAdd && (
              <Button
                size="sm"
                disabled={!canEdit || disabled || isSaving}
                onClick={() => void apply('add')}
              >
                {`Add to the list (${rows(current.size + added)})`}
              </Button>
            )}
            <Button
              size="sm"
              variant={canAdd ? 'outline' : 'default'}
              disabled={!canEdit || disabled || isSaving}
              onClick={() => void apply('replace')}
            >
              {dropped > 0
                ? `Replace the list (${rows(ids.length)})`
                : `Show only ${rows(ids.length)}`}
            </Button>
          </div>
        )}
        {isSaving && <p role="status">Saving chosen rows…</p>}
      </PopoverContent>
    </Popover>
  );
};
