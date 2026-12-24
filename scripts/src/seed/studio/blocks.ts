/** A run of text, or a link to a page of the sample by its key. */
export type Inline =
  | string
  | {
      text: string;
      bold?: boolean;
      color?: string;
      page?: string;
    };

/**
 * One block of a page body, before it has an id. `node`, `source` and `page`
 * hold sample keys, which the builder turns into ids.
 */
export type BlockSpec = {
  type: string;
  attrs?: Record<string, unknown>;
  text?: Inline[];
  children?: BlockSpec[];
  /** The block stands for this page or database. */
  node?: string;
  /** The block shows a view of a database that lives somewhere else. */
  source?: { database: string; view: string };
};

type Text = Inline | Inline[];
const inline = (text: Text) => (Array.isArray(text) ? text : [text]);

export const bold = (text: string, color?: string): Inline => ({
  text,
  bold: true,
  color,
});
export const gray = (text: string): Inline => ({ text, color: 'gray' });
export const link = (text: string, page: string): Inline => ({
  text,
  page,
  bold: true,
});

export const p = (text: Text = [], background?: string): BlockSpec => ({
  type: 'paragraph',
  text: inline(text),
  attrs: background ? { blockBackground: background } : undefined,
});
const heading =
  (level: 1 | 2 | 3) =>
  (text: Text, background?: string): BlockSpec => ({
    ...p(text, background),
    type: `heading${level}`,
  });
export const h1 = heading(1);
export const h2 = heading(2);
export const h3 = heading(3);
export const divider = (): BlockSpec => ({ type: 'horizontalRule' });

export const bullets = (...items: Text[]): BlockSpec => ({
  type: 'bulletList',
  children: items.map((item) => ({ type: 'listItem', children: [p(item)] })),
});
export const steps = (...items: Text[]): BlockSpec => ({
  type: 'orderedList',
  attrs: { start: 1 },
  children: items.map((item) => ({ type: 'listItem', children: [p(item)] })),
});
/** A to-do list. An item that starts with "x " is ticked. */
export const todos = (...items: string[]): BlockSpec => ({
  type: 'taskList',
  children: items.map((item) => ({
    type: 'taskItem',
    attrs: { checked: item.startsWith('x ') },
    children: [p(item.replace(/^x /, ''))],
  })),
});
export const code = (language: string, text: string): BlockSpec => ({
  type: 'codeBlock',
  attrs: { language },
  text: [text],
});

export const callout = (
  icon: string | null,
  background: string | null,
  ...children: BlockSpec[]
): BlockSpec => ({
  type: 'blockquote',
  attrs: { container: true, icon, blockBackground: background },
  children,
});
export const toggle = (summary: Text, ...children: BlockSpec[]): BlockSpec => ({
  type: 'toggle',
  children: [p(summary), ...children],
});
export const columns = (...items: BlockSpec[][]): BlockSpec => ({
  type: 'columnList',
  children: items.map((children) => ({ type: 'column', children })),
});

/** A table whose first column names each row. */
export const labelledTable = (
  rows: { label: string; cells: Text[] }[],
  widths: number[]
): BlockSpec => {
  const cell = (text: Text, column: number, color: string): BlockSpec => ({
    type: 'tableCell',
    attrs: {
      colspan: 1,
      rowspan: 1,
      colwidth: [widths[column]],
      align: null,
      backgroundColor: color,
    },
    children: [p(text)],
  });
  return {
    type: 'table',
    children: rows.map(({ label, cells }) => ({
      type: 'tableRow',
      children: [
        cell(bold(label), 0, 'green'),
        ...cells.map((text, index) => cell(text, index + 1, 'gray')),
      ],
    })),
  };
};

export const page = (key: string): BlockSpec => ({ type: 'page', node: key });
export const database = (key: string): BlockSpec => ({
  type: 'database',
  node: key,
  attrs: { inline: false },
});
/** Shows a database of another page, opened on the named view. */
export const linkedView = (key: string, view: string): BlockSpec => ({
  type: 'database',
  source: { database: key, view },
  attrs: { inline: true },
});
