import { eq, useLiveQuery } from '@tanstack/react-db';
import { Check, ChevronsUpDown } from 'lucide-react';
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
// table -- and putting them all on screen at once freezes the window for
// over a second. Nobody reads past the first screenful anyway: they type a
// name. So the typing is matched against every database, and only this many
// of the matches are drawn.
const VISIBLE_LIMIT = 50;

interface DatabaseSelectProps {
  id: string | null | undefined;
  onChange: (id: string) => void;
}

export const DatabaseSelect = ({ id, onChange }: DatabaseSelectProps) => {
  const workspace = useWorkspace();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');

  const databaseListQuery = useLiveQuery(
    (q) =>
      q
        .from({ nodes: workspace.collections.nodes })
        .where(({ nodes }) => eq(nodes.type, 'database'))
        .orderBy(({ nodes }) => nodes.id, 'asc'),
    []
  );

  const databases = databaseListQuery.data.map(
    (node) => node as LocalDatabaseNode
  );
  const selectedDatabase = id
    ? databases.find((database) => database.id === id)
    : undefined;

  // Searching reaches every database, not only the drawn ones, so narrowing
  // the list never puts one out of reach. The list filters itself from this,
  // rather than letting the command palette match over the drawn items.
  const { visible, matches } = useMemo(() => {
    const term = search.trim().toLowerCase();
    const found: LocalDatabaseNode[] = [];
    let count = 0;

    for (const database of databases) {
      const name = database.name ?? '';
      if (term.length > 0 && !name.toLowerCase().includes(term)) {
        continue;
      }

      count++;
      if (found.length < VISIBLE_LIMIT) {
        found.push(database);
      }
    }

    return { visible: found, matches: count };
  }, [databases, search]);

  return (
    <Popover open={open} onOpenChange={setOpen} modal={true}>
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
              <span className="flex flex-row items-center gap-1">
                <Avatar
                  id={selectedDatabase.id}
                  name={selectedDatabase.name}
                  avatar={selectedDatabase.avatar}
                  className="size-4"
                />
                {selectedDatabase.name}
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
            onValueChange={setSearch}
          />
          {matches === 0 && <CommandEmpty>No databases found.</CommandEmpty>}
          <CommandList>
            <CommandGroup className="h-min overflow-y-auto">
              {visible.map((database) => (
                <CommandItem
                  key={database.id}
                  value={`${database.id} - ${database.name}`}
                  onSelect={() => {
                    onChange(database.id);
                    setOpen(false);
                  }}
                >
                  <div className="flex w-full flex-row items-center gap-2">
                    <Avatar
                      id={database.id}
                      name={database.name}
                      avatar={database.avatar}
                      className="size-4"
                    />
                    <p>{database.name}</p>
                    <Check
                      className={cn(
                        'ml-auto size-4',
                        id === database.id ? 'opacity-100' : 'opacity-0'
                      )}
                    />
                  </div>
                </CommandItem>
              ))}
              {matches > visible.length && (
                <p className="px-2 py-1.5 text-xs text-muted-foreground">
                  {`Showing ${visible.length} of ${matches}. Type to narrow them down.`}
                </p>
              )}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
};
