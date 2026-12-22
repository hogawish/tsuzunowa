import { Search, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { ViewCreateButton } from '@colanode/ui/components/databases/view-create-button';
import { ViewTab } from '@colanode/ui/components/databases/view-tab';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useDatabaseViews } from '@colanode/ui/contexts/database-views';

export const ViewTabs = () => {
  const database = useDatabase();
  const databaseViews = useDatabaseViews();
  const { setKeyword, keyword } = useDatabaseView();

  return (
    // A view keeps its tab however many there are, so this row has to be
    // allowed to shrink and to scroll through itself. Without that it pushes
    // the row wider than the page, taking the settings and filter controls out
    // of reach, or it squeezes each tab until its name reads downwards.
    <>
      <div className="database-view-tabs flex min-w-0 grow basis-28 flex-row items-center gap-3 overflow-x-auto">
        {databaseViews.views.map((view) => (
          <ViewTab
            key={view.id}
            view={view}
            isActive={view.id === databaseViews.activeViewId}
            onClick={() => databaseViews.onActiveViewChange(view.id)}
          />
        ))}
        {database.canEdit && !database.isLocked && <ViewCreateButton />}
      </div>
      {setKeyword && <QuickSearch initial={keyword ?? ''} apply={setKeyword} />}
    </>
  );
};

function QuickSearch({
  initial,
  apply,
}: {
  initial: string;
  apply: (value: string) => void;
}) {
  const [value, setValue] = useState(initial);
  const [composing, setComposing] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (composing) return;
    const term = value.trim();
    if (!term) {
      apply('');
      return;
    }
    const timer = setTimeout(() => apply(term), 250);
    return () => clearTimeout(timer);
  }, [value, composing, apply]);
  const clear = () => {
    setValue('');
    apply('');
    input.current?.focus();
  };
  return (
    <div className="relative my-0.5 ml-auto mr-1 flex h-8 w-48 max-w-[45%] shrink-0 items-center rounded-md border border-input bg-background text-muted-foreground focus-within:ring-2 focus-within:ring-ring">
      <Search
        aria-hidden
        className="pointer-events-none absolute left-2 size-4"
      />
      <input
        ref={input}
        type="search"
        aria-label="Search records by name"
        placeholder="Search name"
        maxLength={200}
        className="h-full min-w-0 flex-1 bg-transparent pl-8 pr-1 text-sm text-foreground outline-none placeholder:text-muted-foreground [&::-webkit-search-cancel-button]:hidden"
        value={value}
        onChange={(event) => setValue(event.target.value)}
        onCompositionStart={() => setComposing(true)}
        onCompositionEnd={() => setComposing(false)}
        onKeyDown={(event) => {
          if (
            event.key === 'Escape' &&
            value &&
            !composing &&
            !event.nativeEvent.isComposing
          ) {
            event.preventDefault();
            event.stopPropagation();
            clear();
          }
        }}
      />
      {value && (
        <button
          type="button"
          aria-label="Clear record search"
          onClick={clear}
          className="flex size-7 shrink-0 items-center justify-center rounded hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X aria-hidden className="size-4" />
        </button>
      )}
    </div>
  );
}
