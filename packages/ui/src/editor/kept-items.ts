import type { SuggestionProps } from '@tiptap/suggestion';

/**
 * A menu looks for its items again whenever its place in the text moves, which
 * is also when others write above it. The items stay while the same is looked
 * for: a new list would start at its first item again.
 */
export const createKeptItems = <T>() => {
  let shown: { query: string; items: T[] } | null = null;
  return {
    keep: (props: SuggestionProps<T>): SuggestionProps<T> => {
      if (shown?.query === props.query)
        return { ...props, items: shown.items, loading: false };
      shown =
        props.loading || props.items.length === 0
          ? null
          : { query: props.query, items: props.items };
      return props;
    },
    forget: () => {
      shown = null;
    },
  };
};
