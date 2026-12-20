import { eq, useLiveQuery } from '@tanstack/react-db';
import { Check, ChevronLeft, ChevronRight, ChevronsUpDown } from 'lucide-react';
import { Fragment, useMemo, useState } from 'react';

import { LocalDatabaseNode } from '@colanode/client/types';
import { Avatar } from '@colanode/ui/components/avatars/avatar';
import { Button } from '@colanode/ui/components/ui/button';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@colanode/ui/components/ui/command';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@colanode/ui/components/ui/popover';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { cn } from '@colanode/ui/lib/utils';

// A workspace can hold thousands of databases -- an import makes one per
// table -- and putting them all on screen at once froze the window for over
// a second. They come a page at a time instead. A page, not a cut: typing
// reaches every database, and the pages reach the ones a search cannot
// separate, such as fifty-one tables that share a name.
const PAGE_SIZE = 50;

const UNTITLED = 'Untitled';

const labelOf = (database: LocalDatabaseNode): string => {
  const name = database.name?.trim();
  return name && name.length > 0 ? name : UNTITLED;
};

const idSuffix = (id: string): string => id.slice(-6);

interface DatabaseSelectProps {
  id: string | null | undefined;
  onChange: (id: string) => void;
}

export const DatabaseSelect = ({ id, onChange }: DatabaseSelectProps) => {
  const workspace = useWorkspace();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);

  const databaseListQuery = useLiveQuery(
    (q) =>
      q
        .from({ nodes: workspace.collections.nodes })
        .where(({ nodes }) => eq(nodes.type, 'database'))
        .orderBy(({ nodes }) => nodes.id, 'asc'),
    []
  );

  // The query's own array is kept, rather than mapped into a new one on
  // every render, so the work below runs when the databases change and not
  // each time a key is pressed elsewhere.
  const databases = databaseListQuery.data as LocalDatabaseNode[];

  const selectedDatabase = id
    ? databases.find((database) => database.id === id)
    : undefined;

  // Typing is matched against every database, never only the drawn ones. A
  // name typed in full comes first, and an id is accepted too, so one
  // database among many that share a word can still be named exactly.
  const matches = useMemo(() => {
    const term = search.trim().toLowerCase();
    if (term.length === 0) {
      return databases;
    }

    const byId: LocalDatabaseNode[] = [];
    const byName: LocalDatabaseNode[] = [];
    const partial: LocalDatabaseNode[] = [];

    for (const database of databases) {
      // A full ID outranks a name, which can be another database's ID.
      if (database.id === search.trim() || database.id.toLowerCase() === term) {
        byId.push(database);
        continue;
      }

      const name = labelOf(database).toLowerCase();
      if (name === term) {
        byName.push(database);
      } else if (
        name.includes(term) ||
        database.id.toLowerCase().includes(term)
      ) {
        partial.push(database);
      }
    }

    return [...byId, ...byName, ...partial];
  }, [databases, search]);

  const pageCount = Math.max(1, Math.ceil(matches.length / PAGE_SIZE));
  // Clamped rather than corrected in an effect, so a page that disappears
  // while the list is open cannot leave the list blank.
  const currentPage = Math.min(page, pageCount - 1);
  const firstOnPage = currentPage * PAGE_SIZE;
  const visible = matches.slice(firstOnPage, firstOnPage + PAGE_SIZE);

  // Count names across the entire workspace, once per change in the query
  // results. A namesake on another page or outside the search still matters.
  const identifiers = useMemo(() => {
    const names = new Map<string, number>();
    const suffixes = new Map<string, number>();
    for (const database of databases) {
      const label = labelOf(database).toLowerCase();
      const suffix = idSuffix(database.id).toLowerCase();
      names.set(label, (names.get(label) ?? 0) + 1);
      suffixes.set(suffix, (suffixes.get(suffix) ?? 0) + 1);
    }

    const result = new Map<string, string>();
    for (const database of databases) {
      const label = labelOf(database).toLowerCase();
      if (label !== UNTITLED.toLowerCase() && (names.get(label) ?? 0) < 2)
        continue;
      const suffix = idSuffix(database.id);
      result.set(
        database.id,
        (suffixes.get(suffix.toLowerCase()) ?? 0) > 1 ? database.id : suffix
      );
    }
    return result;
  }, [databases]);

  const changeOpen = (next: boolean) => {
    setOpen(next);
    // Both ways: a search left over from last time would silently hide most
    // of the list.
    setSearch('');
    if (!next) {
      setPage(0);
      return;
    }

    // Open where the current choice is, so its tick is on screen.
    const index = id
      ? databases.findIndex((database) => database.id === id)
      : -1;
    setPage(index >= 0 ? Math.floor(index / PAGE_SIZE) : 0);
  };

  return (
    <Popover open={open} onOpenChange={changeOpen} modal={true}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          role="combobox"
          aria-expanded={open}
          className="w-full justify-between p-2"
        >
          {selectedDatabase ? (
            <Fragment>
              <span className="flex min-w-0 flex-row items-center gap-1">
                <Avatar
                  id={selectedDatabase.id}
                  name={selectedDatabase.name}
                  avatar={selectedDatabase.avatar}
                  className="size-4"
                />
                <span className="truncate">{labelOf(selectedDatabase)}</span>
                {identifiers.has(selectedDatabase.id) && (
                  <span
                    className="min-w-0 break-all text-xs text-muted-foreground"
                    title={selectedDatabase.id}
                  >
                    {identifiers.get(selectedDatabase.id)}
                  </span>
                )}
              </span>
            </Fragment>
          ) : (
            <span>Select database...</span>
          )}
          <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-96 p-1 overflow-hidden">
        <Command className="min-h-min" shouldFilter={false}>
          <CommandInput
            placeholder="Search databases..."
            className="h-9"
            value={search}
            onValueChange={(value) => {
              setSearch(value);
              setPage(0);
            }}
          />
          {databaseListQuery.isLoading ? (
            <p className="px-2 py-3 text-sm text-muted-foreground">
              Loading databases...
            </p>
          ) : (
            <Fragment>
              {matches.length === 0 && (
                <CommandEmpty>No databases found.</CommandEmpty>
              )}
              <CommandList>
                <CommandGroup className="h-min overflow-y-auto">
                  {visible.map((database) => (
                    <CommandItem
                      key={database.id}
                      value={`${database.id} - ${database.name}`}
                      onSelect={() => {
                        onChange(database.id);
                        changeOpen(false);
                      }}
                    >
                      <div className="flex w-full flex-row items-center gap-2">
                        <Avatar
                          id={database.id}
                          name={database.name}
                          avatar={database.avatar}
                          className="size-4"
                        />
                        <p>{labelOf(database)}</p>
                        {identifiers.has(database.id) && (
                          <span
                            className="break-all text-xs text-muted-foreground"
                            title={database.id}
                          >
                            {identifiers.get(database.id)}
                          </span>
                        )}
                        <Check
                          className={cn(
                            'ml-auto size-4',
                            id === database.id ? 'opacity-100' : 'opacity-0'
                          )}
                        />
                      </div>
                    </CommandItem>
                  ))}
                </CommandGroup>
              </CommandList>
            </Fragment>
          )}
        </Command>
        {!databaseListQuery.isLoading && pageCount > 1 && (
          <div className="flex flex-row items-center justify-between border-t px-2 py-1 text-xs text-muted-foreground">
            <span>
              {`${firstOnPage + 1}–${firstOnPage + visible.length} of ${matches.length}`}
            </span>
            <span className="flex flex-row items-center gap-1">
              <button
                type="button"
                aria-label="Previous databases"
                disabled={currentPage === 0}
                onClick={() => setPage(currentPage - 1)}
                className="rounded p-1 hover:bg-accent disabled:opacity-40"
              >
                <ChevronLeft className="size-4" />
              </button>
              <button
                type="button"
                aria-label="More databases"
                disabled={currentPage >= pageCount - 1}
                onClick={() => setPage(currentPage + 1)}
                className="rounded p-1 hover:bg-accent disabled:opacity-40"
              >
                <ChevronRight className="size-4" />
              </button>
            </span>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
};
