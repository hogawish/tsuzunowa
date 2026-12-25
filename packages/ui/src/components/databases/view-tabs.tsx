import { Search, X } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

import { DatabaseLockBadge } from '@colanode/ui/components/databases/database-lock-badge';
import { ViewCreateButton } from '@colanode/ui/components/databases/view-create-button';
import { ViewTab } from '@colanode/ui/components/databases/view-tab';
import { ViewTabSortable } from '@colanode/ui/components/databases/view-tab-sortable';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useDatabaseViews } from '@colanode/ui/contexts/database-views';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { moveView } from '@colanode/ui/lib/view-order';

export const ViewTabs = () => {
  const workspace = useWorkspace();
  const database = useDatabase();
  const databaseViews = useDatabaseViews();
  const { setKeyword, keyword } = useDatabaseView();
  const isLoading = !!databaseViews.isLoading;
  const { views } = databaseViews;
  // Until every tab is here, the place of a dropped tab is not known.
  const canMove =
    database.canEdit && !database.isLocked && !isLoading && views.length > 1;
  const move = useCallback(
    (viewId: string, anchorId: string, side: 'before' | 'after') => {
      for (const { id, index } of moveView(views, viewId, anchorId, side))
        workspace.collections.nodes.update(id, (draft) => {
          if (draft.type === 'database_view') draft.index = index;
        });
    },
    [workspace.collections, views]
  );
  const row = useRef<HTMLDivElement>(null);
  const wasLoading = useRef(isLoading);

  // The tab on show is drawn alone first. When the others arrive in front of
  // it, keep it in the row's window instead of letting them carry it off.
  useLayoutEffect(() => {
    if (isLoading || !wasLoading.current) return;
    wasLoading.current = false;
    const current = row.current?.querySelector<HTMLElement>(
      '.database-view-tab-current'
    );
    if (!row.current || !current) return;
    const frame = row.current.getBoundingClientRect();
    const tab = current.getBoundingClientRect();
    if (tab.right > frame.right)
      row.current.scrollLeft += tab.right - frame.right;
  }, [isLoading]);

  return (
    // A view keeps its tab however many there are, so this row has to be
    // allowed to shrink and to scroll through itself. Without that it pushes
    // the row wider than the page, taking the settings and filter controls out
    // of reach, or it squeezes each tab until its name reads downwards.
    <>
      <DatabaseLockBadge />
      <div
        ref={row}
        className="database-view-tabs flex min-w-0 grow basis-28 flex-row items-center gap-3 overflow-x-auto"
      >
        {views.map((view, position) => {
          const tab = (
            <ViewTab
              key={view.id}
              view={view}
              isActive={view.id === databaseViews.activeViewId}
              onClick={() => databaseViews.onActiveViewChange(view.id)}
            />
          );
          return canMove ? (
            <ViewTabSortable
              key={view.id}
              viewId={view.id}
              isFirst={position === 0}
              onMove={move}
            >
              {tab}
            </ViewTabSortable>
          ) : (
            tab
          );
        })}
        {isLoading && (
          <span
            role="status"
            data-export-file-loading
            className="shrink-0 p-1 pl-0 text-sm text-muted-foreground"
          >
            Loading views…
          </span>
        )}
        {database.canEdit && !database.isLocked && <ViewCreateButton />}
      </div>
      {setKeyword && <QuickSearch initial={keyword ?? ''} apply={setKeyword} />}
    </>
  );
};

// Letters typed with a Japanese IME stay full-width until they are converted,
// and names are nearly always written with half-width ones.
const halfWidth = (text: string) =>
  text.replace(/[\uFF01-\uFF5E]/g, (letter) =>
    String.fromCharCode(letter.charCodeAt(0) - 0xfee0)
  );

function QuickSearch({
  initial,
  apply,
}: {
  initial: string;
  apply: (value: string) => void;
}) {
  const [value, setValue] = useState(initial);
  const [composition, setComposition] = useState<{
    before: string;
    after: string;
  } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  // Text still being converted is searched for as well. Only the term leaves
  // this field: its value is what the IME wrote, so the conversion goes on.
  useEffect(() => {
    // Only fold the active conversion. Keep confirmed full-width names intact.
    const before = composition?.before ?? '';
    const after = composition?.after ?? '';
    const term = (
      composition &&
      value.startsWith(before) &&
      value.endsWith(after) &&
      value.length >= before.length + after.length
        ? before +
          halfWidth(value.slice(before.length, value.length - after.length)) +
          after
        : value
    ).trim();
    if (!term) {
      apply('');
      return;
    }
    const timer = setTimeout(() => apply(term), 250);
    return () => clearTimeout(timer);
  }, [value, composition, apply]);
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
        onCompositionStart={({ currentTarget: field }) => {
          setComposition({
            before: field.value.slice(0, field.selectionStart ?? 0),
            after: field.value.slice(field.selectionEnd ?? field.value.length),
          });
        }}
        onCompositionEnd={(event) => {
          setComposition(null);
          setValue(event.currentTarget.value);
        }}
        onKeyDown={(event) => {
          // While converting, Escape belongs to the IME. Safari has already
          // ended the composition by then and only the key code still tells.
          if (
            event.key === 'Escape' &&
            value &&
            !composition &&
            !event.nativeEvent.isComposing &&
            event.keyCode !== 229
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
