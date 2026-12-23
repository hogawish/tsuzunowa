import { ListChecks, Minus, Plus, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';

import type { DatabaseViewFilterAttributes } from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import { Checkbox } from '@colanode/ui/components/ui/checkbox';
import { Input } from '@colanode/ui/components/ui/input';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@colanode/ui/components/ui/popover';
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@colanode/ui/components/ui/tabs';
import { useDatabase } from '@colanode/ui/contexts/database';
import {
  DatabaseViewContext,
  useDatabaseView,
} from '@colanode/ui/contexts/database-view';
import { useChosenRows } from '@colanode/ui/hooks/use-chosen-rows';
import { useRecordsQuery } from '@colanode/ui/hooks/use-records-query';
import { cn } from '@colanode/ui/lib/utils';

const NO_FILTERS: DatabaseViewFilterAttributes[] = [];

/**
 * Shows that a view is narrowed to rows someone picked, and lets an editor
 * turn that on and off or change which rows are picked.
 */
export const ViewChosenRows = () => {
  const view = useDatabaseView();
  const editor = useChosenRows();
  const chosen = view.chosenRows;
  if (!chosen) return null;

  return (
    <Popover
      open={!!view.isChosenRowsOpened}
      onOpenChange={(open) => {
        if (!editor.isSaving) view.setChosenRowsOpened?.(open);
      }}
    >
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={cn(
            'text-xs',
            !chosen.enabled && 'border-dashed text-muted-foreground'
          )}
        >
          <ListChecks className="size-4" />
          {chosen.enabled
            ? `Only chosen rows (${chosen.ids.length})`
            : `Chosen rows: off (${chosen.ids.length})`}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        aria-label="Chosen rows"
        collisionPadding={8}
        className="w-96 max-w-[calc(100vw-1rem)] max-h-[var(--radix-popover-content-available-height)] overflow-y-auto p-2"
      >
        <ChosenRowsEditor {...chosen} editor={editor} />
      </PopoverContent>
    </Popover>
  );
};

// Keep in-progress IME text out of the list and the local query worker.
const RowSearch = ({ apply }: { apply: (value: string) => void }) => {
  const [value, setValue] = useState('');
  const [composing, setComposing] = useState(false);
  useEffect(() => {
    if (composing) return;
    const term = value.trim();
    if (!term) {
      apply('');
      return;
    }
    const timer = setTimeout(() => apply(term), 250);
    return () => clearTimeout(timer);
  }, [apply, value, composing]);
  return (
    <Input
      type="search"
      aria-label="Search rows by name"
      placeholder="Search rows by name..."
      maxLength={200}
      value={value}
      onCompositionStart={() => setComposing(true)}
      onCompositionEnd={() => setComposing(false)}
      onChange={(event) => setValue(event.target.value)}
    />
  );
};

const ChosenRowsEditor = ({
  ids,
  enabled,
  saved,
  editor,
}: {
  ids: readonly string[];
  enabled: boolean;
  saved: boolean;
  editor: ReturnType<typeof useChosenRows>;
}) => {
  const database = useDatabase();
  const view = useDatabaseView();
  const [search, setSearch] = useState('');
  const [removing, setRemoving] = useState(false);
  const { canEdit, isSaving, setEnabled, setChosen, remove } = editor;
  // Turning on an empty selection would empty the view for everyone.
  const nothingToShow = !enabled && ids.length === 0;

  return (
    <div className="flex flex-col gap-2 text-sm" aria-busy={isSaving}>
      <label className="flex items-center gap-2 p-1">
        <Checkbox
          checked={enabled}
          disabled={!canEdit || isSaving || nothingToShow}
          onCheckedChange={(checked) => void setEnabled(checked === true)}
        />
        Show only chosen rows
      </label>
      {canEdit && (
        <p className="px-1 text-xs text-muted-foreground">
          {nothingToShow
            ? 'Add rows first, then turn this on. Until then the view keeps showing every row.'
            : ids.length === 0
              ? 'No rows are chosen, so this view is empty for everyone.'
              : enabled
                ? 'Everyone using this view sees only these rows. Changes apply to them too.'
                : 'Turning this on hides all other rows for everyone using this view.'}
        </p>
      )}
      {database.canEdit && database.isLocked && (
        <p className="px-1 text-xs text-muted-foreground">
          This database is locked. Unlock it to change the chosen rows.
        </p>
      )}
      <RowSearch apply={setSearch} />
      {/* The lists look past the selection and have a search of their own. */}
      <DatabaseViewContext.Provider
        value={{ ...view, recordIds: undefined, keyword: search }}
      >
        <Tabs defaultValue={nothingToShow ? 'others' : 'chosen'}>
          <TabsList className="w-full">
            <TabsTrigger value="chosen">Chosen ({ids.length})</TabsTrigger>
            <TabsTrigger value="others">
              {enabled ? 'Hidden rows' : 'Not chosen'}
            </TabsTrigger>
          </TabsList>
          <TabsContent value="chosen">
            <RowList
              mode="include"
              ids={ids}
              disabled={isSaving}
              onSelect={canEdit ? (id) => void setChosen(id, false) : undefined}
            />
          </TabsContent>
          <TabsContent value="others">
            <RowList
              mode="exclude"
              ids={ids}
              disabled={isSaving}
              onSelect={canEdit ? (id) => void setChosen(id, true) : undefined}
            />
          </TabsContent>
        </Tabs>
      </DatabaseViewContext.Provider>
      {canEdit && saved && (
        <div className="border-t pt-2">
          {removing ? (
            <div className="flex flex-col gap-2 px-1">
              <p className="text-xs text-muted-foreground">
                The list of chosen rows is lost and the view shows every row
                that matches its filters, for everyone. The rows themselves are
                kept.
              </p>
              <div className="flex gap-2">
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  disabled={isSaving}
                  onClick={async () => {
                    if (await remove()) view.setChosenRowsOpened?.(false);
                  }}
                >
                  Remove list
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={isSaving}
                  onClick={() => setRemoving(false)}
                >
                  Cancel
                </Button>
              </div>
            </div>
          ) : (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="text-xs"
              disabled={isSaving}
              onClick={() => setRemoving(true)}
            >
              <Trash2 className="size-4" />
              Remove chosen rows from this view
            </Button>
          )}
        </div>
      )}
      {isSaving && <p role="status">Saving chosen rows…</p>}
    </div>
  );
};

const RowList = ({
  mode,
  ids,
  disabled,
  onSelect,
}: {
  mode: 'include' | 'exclude';
  ids: readonly string[];
  disabled: boolean;
  onSelect?: (recordId: string) => void;
}) => {
  const view = useDatabaseView();
  const isChosen = mode === 'include';
  // A chosen row can be taken out even when a filter also hides it. Among the
  // others, only rows that would really appear once chosen are offered.
  const query = useRecordsQuery(
    isChosen ? NO_FILTERS : view.filters,
    view.sorts,
    undefined,
    { mode, values: ids }
  );
  const missing =
    isChosen && query.isReady && !query.hasNextPage && !view.keyword
      ? ids.length - query.data.length
      : 0;

  return (
    <div className="flex flex-col gap-1">
      {!isChosen && view.filters.length > 0 && (
        <p className="px-1 text-xs text-muted-foreground">
          Rows that do not match the filters are not listed.
        </p>
      )}
      <ul key={view.keyword} className="max-h-64 overflow-y-auto">
        {query.data.map((record) => {
          const name = record.name || 'Unnamed';
          const action = isChosen ? 'Remove' : 'Add';
          return (
            <li
              key={record.id}
              className="flex min-h-8 items-center justify-between gap-2 rounded-md px-1 hover:bg-accent"
            >
              <span className="min-w-0 truncate" title={name}>
                {name}
              </span>
              {onSelect && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="shrink-0 text-xs"
                  aria-label={`${action} ${name}`}
                  disabled={disabled}
                  onClick={() => onSelect(record.id)}
                >
                  {isChosen ? (
                    <Minus className="size-4" />
                  ) : (
                    <Plus className="size-4" />
                  )}
                  {action}
                </Button>
              )}
            </li>
          );
        })}
      </ul>
      {query.isError ? (
        <p role="alert" className="p-1">
          Could not load rows.
        </p>
      ) : !query.isReady ? (
        <p role="status" className="p-1 text-muted-foreground">
          Loading rows…
        </p>
      ) : query.data.length === 0 ? (
        <p className="p-1 text-muted-foreground">No rows</p>
      ) : null}
      {missing > 0 && (
        <p className="px-1 text-xs text-muted-foreground">
          {`${missing} chosen ${missing === 1 ? 'row is' : 'rows are'} not available, and may have been deleted.`}
        </p>
      )}
      {query.hasNextPage && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={query.isFetchingNextPage}
          onClick={() => query.fetchNextPage()}
        >
          {query.isFetchingNextPage ? 'Loading…' : 'Load more rows'}
        </Button>
      )}
    </div>
  );
};
