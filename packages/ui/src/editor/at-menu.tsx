import {
  useFloating,
  offset,
  flip,
  shift,
  autoUpdate,
  FloatingPortal,
  VirtualElement,
} from '@floating-ui/react';
import type { Editor, Range } from '@tiptap/core';
import { ReactRenderer } from '@tiptap/react';
import {
  findSuggestionMatch,
  type SuggestionKeyDownProps,
  type SuggestionOptions,
  type SuggestionProps,
} from '@tiptap/suggestion';
import { CalendarDays, Clock } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

import { EditorContext, LocalPageNode, User } from '@colanode/client/types';
import { Avatar } from '@colanode/ui/components/avatars/avatar';
import {
  ScrollArea,
  ScrollViewport,
  ScrollBar,
} from '@colanode/ui/components/ui/scroll-area';
import { createKeptItems } from '@colanode/ui/editor/kept-items';
import { buildPageLink } from '@colanode/ui/lib/block-links';
import {
  type DateSuggestion,
  findDateSuggestions,
} from '@colanode/ui/lib/date-suggestions';
import { isInputMethodKey } from '@colanode/ui/lib/ime';
import { updateScrollView } from '@colanode/ui/lib/utils';

export type AtMenuInsert =
  | { type: 'date'; date: DateSuggestion }
  | { type: 'page'; page: LocalPageNode };
export type AtMenuItem = { type: 'user'; user: User } | AtMenuInsert;

const navigationKeys = ['ArrowUp', 'ArrowDown', 'Enter'];
const PAGE_LIMIT = 5;

const getItemKey = (item: AtMenuItem) => {
  if (item.type === 'user') return item.user.id;
  return item.type === 'page' ? item.page.id : item.date.key;
};

const ItemIcon = ({ item }: { item: AtMenuItem }) => {
  if (item.type === 'date') {
    const Icon = item.date.hasTime ? Clock : CalendarDays;
    return <Icon className="size-4 text-foreground" />;
  }
  const { id, name, avatar } = item.type === 'user' ? item.user : item.page;
  return <Avatar id={id} name={name} avatar={avatar} className="size-8" />;
};

const ItemText = ({ item }: { item: AtMenuItem }) => {
  let name = '';
  let description = '';
  if (item.type === 'user') {
    name = item.user.name;
    description = item.user.email;
  } else if (item.type === 'page') {
    name = item.page.name;
    description = 'Link to page';
  } else {
    name = item.date.name;
    description = item.date.getPreview(new Date());
  }
  return (
    <div className="flex-1">
      <p className="font-medium">{name}</p>
      <p className="text-sm text-muted-foreground">{description}</p>
    </div>
  );
};

const CommandList = ({
  items,
  command,
  range,
  props,
}: {
  items: AtMenuItem[];
  command: (item: AtMenuItem, range: Range) => void;
  range: Range;
  props: SuggestionProps<AtMenuItem>;
}) => {
  const [selectedIndex, setSelectedIndex] = useState(0);

  const { refs, floatingStyles, update } = useFloating({
    placement: 'bottom-start',
    middleware: [offset(6), flip(), shift()],
    whileElementsMounted: autoUpdate,
    strategy: 'fixed',
  });

  useLayoutEffect(() => {
    const rect = props.clientRect?.();
    if (!rect) return;

    const virtualEl = {
      getBoundingClientRect: () => rect,
      contextElement: props.editor.view.dom as Element,
    };

    refs.setPositionReference(virtualEl as VirtualElement);
    update();
  }, [props.clientRect, props.editor.view.dom, refs, update]);

  const selectItem = useCallback(
    (index: number) => {
      const item = items[index];
      if (item) {
        command(item, range);
      }
    },
    [command, items, range]
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isInputMethodKey(e) || items.length === 0) {
        return false;
      }

      if (navigationKeys.includes(e.key)) {
        e.preventDefault();
        if (e.key === 'ArrowUp') {
          setSelectedIndex((selectedIndex + items.length - 1) % items.length);
          return true;
        }
        if (e.key === 'ArrowDown') {
          setSelectedIndex((selectedIndex + 1) % items.length);
          return true;
        }
        if (e.key === 'Enter') {
          selectItem(selectedIndex);
          return true;
        }
        return false;
      }

      return false;
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [items, selectedIndex, setSelectedIndex, selectItem]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [items]);

  const scrollContainer = useRef<HTMLDivElement>(null);
  const listContainer = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const item = listContainer?.current?.children[selectedIndex] as HTMLElement;

    if (item && scrollContainer?.current) {
      updateScrollView(scrollContainer.current, item);
    }
  }, [selectedIndex]);

  return items.length > 0 ? (
    <FloatingPortal>
      <div ref={refs.setFloating} style={{ ...floatingStyles, zIndex: 60 }}>
        <div
          id="mention-command"
          className="z-50 min-w-32 w-80 rounded-md border bg-popover text-popover-foreground p-1 shadow-md animate-in fade-in-0 zoom-in-95 slide-in-from-top-2 overflow-hidden"
        >
          <ScrollArea className="h-80">
            <ScrollViewport ref={scrollContainer}>
              <div ref={listContainer}>
                {items.map((item, index) => (
                  <button
                    type="button"
                    className={`relative flex w-full cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-sm text-left outline-hidden select-none focus:bg-accent focus:text-accent-foreground hover:bg-accent hover:text-accent-foreground ${
                      index === selectedIndex
                        ? 'bg-accent text-accent-foreground'
                        : ''
                    }`}
                    key={getItemKey(item)}
                    onClick={() => selectItem(index)}
                    onPointerDownCapture={(e) => {
                      // Added this event handler because the onClick handler was not working
                      e.preventDefault();
                      e.stopPropagation();
                      selectItem(index);
                    }}
                  >
                    <div className="flex size-10 min-w-10 items-center justify-center rounded-md border bg-background">
                      <ItemIcon item={item} />
                    </div>
                    <ItemText item={item} />
                  </button>
                ))}
              </div>
            </ScrollViewport>
            <ScrollBar orientation="vertical" />
          </ScrollArea>
        </div>
      </div>
    </FloatingPortal>
  ) : null;
};

export const createAtMenuRenderer =
  (onOpenChange?: (editor: Editor, isOpen: boolean) => void) => () => {
    let component: ReactRenderer | null = null;
    let editor: Editor | null = null;
    // Also while the items load, so that a quick Enter is not a line break.
    let isOpen = false;
    const kept = createKeptItems<AtMenuItem>();

    const show = (props: SuggestionProps<AtMenuItem>) => {
      editor = props.editor;
      isOpen = props.loading || props.items.length > 0;
      onOpenChange?.(editor, isOpen);
    };

    return {
      onStart: (props: SuggestionProps<AtMenuItem>) => {
        show(props);
        component = new ReactRenderer(CommandList, {
          props: {
            ...props,
            props,
          },
          editor: props.editor,
        });
      },
      onUpdate: (update: SuggestionProps<AtMenuItem>) => {
        const props = kept.keep(update);
        show(props);
        component?.updateProps({
          ...props,
          props,
        });
      },
      // A key for an input method chooses nothing, but is held back as well:
      // the editor would take the Enter for a line break.
      onKeyDown: ({ event }: SuggestionKeyDownProps) =>
        navigationKeys.includes(event.key) &&
        (isOpen || isInputMethodKey(event)),
      onExit: () => {
        kept.forget();
        component?.destroy();
        isOpen = false;
        if (editor) {
          onOpenChange?.(editor, false);
        }
      },
    };
  };

// The plain sign and the full-width one. Escaped, because in the source the
// two are easily mistaken for, or turned into, each other.
const signs = ['\u0040', '\uff20'];

// Japanese has no space to put before the sign, and an input method may write
// it full-width. After a letter or a digit it belongs to an address.
export const findAtMenuMatch: NonNullable<
  SuggestionOptions['findSuggestionMatch']
> = (config) => {
  const { $position } = config;
  // With both on a line, the one next to the cursor is being typed.
  const match = signs
    .map((char) =>
      findSuggestionMatch({ ...config, char, allowedPrefixes: null })
    )
    .filter((found) => found !== null)
    .sort((a, b) => b.range.from - a.range.from)[0];
  if (!match) return null;

  const before = $position.doc.textBetween(
    Math.max($position.start(), match.range.from - 1),
    match.range.from,
    undefined,
    ' '
  );
  return /[A-Za-z0-9._%+\-/]/.test(before) ? null : match;
};

const findPages = async (
  query: string,
  context: EditorContext | null
): Promise<LocalPageNode[]> => {
  // Only a web address works for whoever opens the link.
  if (!query || !context || !/^https?:/.test(window.location.origin)) return [];
  try {
    return await window.colanode.executeQuery({
      type: 'page.search',
      userId: context.userId,
      searchQuery: query,
      exclude: [context.documentId],
      limit: PAGE_LIMIT,
    });
  } catch {
    // The dates need nothing that could be missing.
    return [];
  }
};

export const findAtMenuInserts = async (
  query: string,
  context: EditorContext | null
): Promise<AtMenuInsert[]> => {
  const pages = await findPages(query, context);
  return [
    ...findDateSuggestions(query, new Date()).map((date) => ({
      type: 'date' as const,
      date,
    })),
    ...pages.map((page) => ({ type: 'page' as const, page })),
  ];
};

// Both kinds become ordinary text, so nothing about them changes later and
// every place that reads a document already understands them.
export const insertAtMenuItem = (
  editor: Editor,
  range: Range,
  item: AtMenuInsert,
  context: EditorContext | null
) => {
  editor
    .chain()
    .focus()
    .command(({ tr, state }) => {
      if (item.type === 'date') {
        tr.insertText(item.date.getText(new Date()), range.from, range.to);
        return true;
      }

      const link = state.schema.marks.link;
      if (!link || !context) return false;
      const href = buildPageLink(
        window.location.origin,
        context.workspaceId,
        item.page.id
      );
      const marks = link
        .create({ href })
        .addToSet(tr.doc.resolve(range.from).marks());
      tr.replaceWith(
        range.from,
        range.to,
        state.schema.text(item.page.name || 'Untitled', marks)
      );
      return true;
    })
    .run();
};
