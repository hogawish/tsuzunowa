import {
  getErrorText,
  getShownType,
  isErrorValue,
  isLinkAddress,
  readFieldCell,
  type DatabaseViewLayout,
  type FieldAttributes,
} from '@colanode/core';
import {
  classes,
  colorClass,
  escapeHtml,
  openTag,
  tag,
} from '@colanode/server/lib/static-site/html';
import type {
  SiteFileLink,
  SiteLink,
} from '@colanode/server/lib/static-site/render-document';
import type { SiteRecord } from '@colanode/server/lib/static-site/rollups';
import type { SelectedView } from '@colanode/server/lib/static-site/select-views';

export type SiteValueReferences = {
  /** Null for a page or row that is not exported. */
  link: (id: string) => SiteLink | null;
  person: (id: string) => string;
};

export type SiteDatabaseReferences = SiteValueReferences & {
  cover: (
    recordId: string,
    mode: 'first-image' | 'page-cover'
  ) => SiteFileLink | null;
};

type SiteValue = {
  html: string;
  /** What the reader's page sorts and filters by. Never more than is shown. */
  key?: string | number;
};

const choice = (html: string) => tag('span', { 'data-choice': true }, html);

const missing = (text: string) => tag('span', { class: 'missing' }, text);

const renderTime = (iso: string): SiteValue => {
  const time = new Date(iso);
  if (Number.isNaN(time.getTime())) return { html: '' };
  const value = time.toISOString();
  return {
    key: value,
    // The page writes it out in the reader's own time and manner.
    html: tag(
      'time',
      { datetime: value, 'data-time': true },
      `${value.slice(0, 16).replace('T', ' ')} UTC`
    ),
  };
};

/** Draws one value, or an empty text when there is nothing to show. */
export const renderValue = (
  field: FieldAttributes,
  record: SiteRecord,
  references: SiteValueReferences
): SiteValue => {
  const { original } = readFieldCell(record.fields, field);
  // The type of the column was changed and cannot hold what the cell held.
  if (original !== null)
    return {
      html: tag(
        'span',
        {
          class: 'original',
          title: 'Not converted when the type of this column was changed',
        },
        escapeHtml(original)
      ),
    };
  const value = record.fields[field.id]?.value;
  const ids = Array.isArray(value)
    ? value
    : typeof value === 'string' && value
      ? [value]
      : [];
  const people = (list: string[]): SiteValue => ({
    html: list.map((id) => choice(escapeHtml(references.person(id)))).join(' '),
    key: list.map(references.person).join(', '),
  });
  switch (field.type) {
    case 'boolean':
      return {
        html: tag('input', {
          type: 'checkbox',
          checked: value === true,
          disabled: true,
          'aria-label': field.name,
        }),
        key: value === true ? 1 : 0,
      };
    case 'created_at':
      return renderTime(record.createdAt);
    case 'updated_at':
      return record.updatedAt ? renderTime(record.updatedAt) : { html: '' };
    case 'created_by':
      return people([record.createdBy]);
    case 'updated_by':
      return record.updatedBy ? people([record.updatedBy]) : { html: '' };
    case 'collaborator':
      return people(ids);
    case 'date': {
      const day = typeof value === 'string' ? new Date(value) : null;
      if (!day || Number.isNaN(day.getTime())) return { html: '' };
      // A date field holds a day in UTC, wherever the reader is.
      const iso = day.toISOString().slice(0, 10);
      return {
        html: tag('time', { datetime: iso, 'data-day': true }, iso),
        key: iso,
      };
    }
    case 'select':
    case 'multi_select': {
      const options = ids.flatMap((id) => field.options?.[id] ?? []);
      return {
        html: options
          .map(({ name, color }) =>
            tag(
              'span',
              {
                class: classes('badge', colorClass('option', color)),
                'data-choice': true,
              },
              escapeHtml(name)
            )
          )
          .join(' '),
        key: options.map(({ name }) => name).join(', '),
      };
    }
    case 'relation': {
      const links = ids.flatMap((id) => references.link(id) ?? []);
      const left = ids.length - links.length;
      return {
        html: [
          ...links.map(({ href, name }) =>
            tag(
              'a',
              { class: 'relation', href, 'data-choice': true },
              escapeHtml(name || 'Unnamed')
            )
          ),
          // The name of a row that is not exported stays out.
          ...(left > 0 ? [missing(`${left} not included`)] : []),
        ].join(' '),
        key: links.map(({ name }) => name).join(', '),
      };
    }
    case 'rollup': {
      const cell = record.rollups?.[field.id];
      if (cell === null) return { html: missing('Not available') };
      // An old result must not pass for the current one.
      if (cell?.isCalculating) return { html: missing('Calculating') };
      if (!cell || cell.value === null) return { html: '' };
      if (isErrorValue(cell.value))
        return { html: missing(escapeHtml(getErrorText(cell.value))) };
      const shown = { ...field, type: getShownType(field) } as FieldAttributes;
      return renderValue(shown, record, references);
    }
    case 'number':
      return typeof value === 'number'
        ? { html: String(value), key: value }
        : { html: '' };
    case 'url': {
      if (typeof value !== 'string' || !value) return { html: '' };
      const opens =
        isLinkAddress(value) && /^[a-z][a-z0-9+.-]*:/i.test(value.trim());
      return {
        html: opens
          ? tag(
              'a',
              {
                class: 'url',
                href: value.trim(),
                target: '_blank',
                rel: 'noopener noreferrer',
              },
              escapeHtml(value)
            )
          : escapeHtml(value),
        key: value,
      };
    }
    case 'text':
    case 'email':
    case 'phone':
      return typeof value === 'string'
        ? { html: escapeHtml(value), key: value }
        : { html: '' };
    default:
      return { html: '' };
  }
};

/** As wide as the app draws a column that nobody has resized. */
const defaultWidth = (type: FieldAttributes['type']) =>
  type === 'boolean' ? 100 : type === 'number' ? 150 : 200;

const layoutNames: Partial<Record<DatabaseViewLayout, string>> = {
  calendar: 'Calendar',
  timeline: 'Timeline',
  canvas: 'Canvas',
};

type ViewInput = {
  view: SelectedView;
  nameField: string;
  records: ReadonlyMap<string, SiteRecord>;
  /** How the rollups are calculated, by field. */
  rollupNotes: ReadonlyMap<string, string>;
  references: SiteDatabaseReferences;
};

const renderView = function* ({
  view,
  nameField,
  records,
  rollupNotes,
  references,
}: ViewInput): Generator<string> {
  // A calendar, a timeline and a canvas are written as the rows they show,
  // with the date or the field that gives each its place.
  const isRows = view.layout === 'table' || view.layout in layoutNames;
  const columns = isRows
    ? [
        ...view.placedBy
          .filter(({ id }) => !view.fields.some(({ field }) => field.id === id))
          .map((field) => ({ field, width: null })),
        ...view.fields,
      ]
    : view.fields;
  const number = new Map(view.recordIds.map((id, index) => [id, index]));
  const rows = function* (ids: string[], draw: (record: SiteRecord) => string) {
    for (const id of ids) {
      const record = records.get(id);
      if (record) yield draw(record);
    }
  };
  const nameOf = (record: SiteRecord) =>
    record.name
      ? tag('span', { class: 'row-name' }, escapeHtml(record.name))
      : tag('span', { class: 'unnamed' }, 'Unnamed');
  const rowAttributes = (record: SiteRecord) => ({
    'data-row': number.get(record.id),
  });
  const valueAttributes = (index: number, { key }: SiteValue) => ({
    'data-field': index,
    'data-key': key,
  });
  const cardFields = (record: SiteRecord) =>
    columns
      .map(({ field }, index) => {
        const value = renderValue(field, record, references);
        // A field with no value takes no space on a card.
        return value.html
          ? tag(
              'div',
              {
                title: [field.name, rollupNotes.get(field.id)]
                  .filter(Boolean)
                  .join(': '),
                ...valueAttributes(index, value),
              },
              value.html
            )
          : '';
      })
      .join('');
  const link = (record: SiteRecord, className: string, inner: string) =>
    tag(
      'a',
      { class: className, href: references.link(record.id)?.href },
      inner
    );
  const name = (record: SiteRecord) =>
    tag(
      'div',
      { class: 'card-title', 'data-field': 'name', 'data-key': record.name },
      nameOf(record)
    );

  const renderTable = function* () {
    const widths = [
      Math.max(view.nameWidth ?? 300, 300),
      ...columns.map(({ field, width }) =>
        Math.max(width ?? defaultWidth(field.type), 40)
      ),
    ];
    const total = widths.reduce((sum, width) => sum + width, 0);
    yield openTag('div', { class: 'table-scroll', tabindex: 0 }) +
      openTag('table', {
        class: classes('rows', view.wrapCells && 'wrap'),
        style: `width:${total}px`,
      }) +
      tag(
        'colgroup',
        {},
        ...widths.map((width) => tag('col', { style: `width:${width}px` }))
      ) +
      tag(
        'thead',
        {},
        tag(
          'tr',
          {},
          tag('th', { scope: 'col' }, escapeHtml(nameField)),
          ...columns.map(({ field }) =>
            tag(
              'th',
              { scope: 'col', title: rollupNotes.get(field.id) },
              escapeHtml(field.name)
            )
          )
        )
      ) +
      openTag('tbody', { 'data-rows': true });
    yield* rows(view.recordIds, (record) =>
      tag(
        'tr',
        rowAttributes(record),
        tag(
          'td',
          { 'data-field': 'name', 'data-key': record.name },
          link(record, 'row-link', nameOf(record))
        ),
        ...columns.map(({ field }, index) => {
          const value = renderValue(field, record, references);
          return tag(
            'td',
            valueAttributes(index, value),
            value.html && tag('div', { class: 'cell' }, value.html)
          );
        })
      )
    );
    yield '</tbody></table></div>';
  };

  const renderList = function* () {
    yield openTag('ul', { class: 'list', 'data-rows': true });
    yield* rows(view.recordIds, (record) => {
      const values = cardFields(record);
      return tag(
        'li',
        rowAttributes(record),
        link(record, 'list-name', name(record)),
        values && tag('div', { class: 'list-fields' }, values)
      );
    });
    yield '</ul>';
  };

  const renderGallery = function* () {
    const mode = view.gallery?.cover ?? 'first-image';
    yield openTag('div', { class: 'gallery', 'data-rows': true });
    yield* rows(view.recordIds, (record) => {
      const cover = mode === 'none' ? null : references.cover(record.id, mode);
      const values = cardFields(record);
      return tag(
        'div',
        { class: 'gallery-card', ...rowAttributes(record) },
        cover?.href
          ? tag(
              'div',
              {
                class: classes(
                  'cover',
                  `cover-${view.gallery?.size ?? 'medium'}`,
                  view.gallery?.aspect === 'contain' && 'cover-contain'
                ),
              },
              tag('img', { src: cover.href, loading: 'lazy' })
            )
          : '',
        tag(
          'div',
          { class: 'gallery-details' },
          link(record, 'card-link', name(record)),
          values &&
            tag(
              'div',
              {
                class: classes(
                  'card-fields',
                  view.gallery?.compact && 'compact'
                ),
              },
              values
            )
        )
      );
    });
    yield '</div>';
  };

  const renderBoard = function* () {
    if (!view.board) {
      yield tag('p', { class: 'empty' }, 'This board has no group.');
      return;
    }
    const { field, columns: lanes } = view.board;
    const options =
      field.type === 'select' || field.type === 'multi_select'
        ? (field.options ?? {})
        : null;
    yield openTag('div', { class: 'board', tabindex: 0 });
    // An option without cards still names itself on the board, as there.
    for (const { value, recordIds } of lanes) {
      const option = value && options ? options[value] : undefined;
      const title =
        value === null
          ? tag('span', { class: 'unnamed' }, escapeHtml(`No ${field.name}`))
          : option
            ? tag(
                'span',
                {
                  class: classes('badge', colorClass('option', option.color)),
                },
                escapeHtml(option.name)
              )
            : tag('span', {}, escapeHtml(references.person(value)));
      yield openTag('div', { class: 'lane' }) +
        tag(
          'div',
          { class: 'lane-title' },
          title,
          tag(
            'span',
            { class: 'lane-count', 'data-count': true },
            String(recordIds.length)
          )
        ) +
        openTag('div', { class: 'lane-cards', 'data-rows': true });
      yield* rows(recordIds, (record) => {
        const values = cardFields(record);
        return tag(
          'div',
          { class: 'board-card', ...rowAttributes(record) },
          link(record, 'card-link', name(record)),
          values && tag('div', { class: 'card-fields' }, values)
        );
      });
      yield '</div></div>';
    }
    yield '</div>';
  };

  const draw =
    view.layout === 'list'
      ? renderList
      : view.layout === 'gallery'
        ? renderGallery
        : view.layout === 'board'
          ? renderBoard
          : renderTable;
  const shownAs = layoutNames[view.layout];
  yield openTag('section', {
    class: 'view',
    'data-view': true,
    'data-name': view.name || 'Unnamed',
    // Only what is on show can be chosen in a filter.
    'data-fields': JSON.stringify([
      { id: 'name', name: nameField, type: 'text' },
      ...columns.map(({ field }, index) => ({
        id: String(index),
        name: field.name,
        // The reader's page compares a result like any other value.
        type: getShownType(field),
      })),
    ]),
  }) +
    tag('h3', { class: 'view-name' }, escapeHtml(view.name || 'Unnamed')) +
    (shownAs
      ? tag(
          'p',
          { class: 'view-note' },
          `${shownAs} view, written here as a table.`
        )
      : '') +
    (view.isCalculating
      ? tag(
          'p',
          { class: 'view-note' },
          'Rows may be missing or in another place: a rollup or formula of this view was still being calculated.'
        )
      : '');
  yield* draw();
  if (!view.recordIds.length) yield tag('p', { class: 'empty' }, 'No records');
  yield '</section>';
};

/**
 * Draws the tabs of a database, row by row. The script of the page only picks
 * one of them.
 */
export const renderDatabase = function* (
  input: Omit<ViewInput, 'view'> & {
    views: SelectedView[];
    /** The tab that stands open first, and otherwise the first of them. */
    initialViewId?: string | null;
  }
): Generator<string> {
  const { views, initialViewId, ...rest } = input;
  const initial = views.findIndex(({ id }) => id === initialViewId);
  yield openTag('div', {
    class: 'database',
    'data-database': Math.max(initial, 0),
  });
  for (const view of views) yield* renderView({ view, ...rest });
  if (!views.length)
    yield tag('p', { class: 'empty' }, 'This database has no views.');
  yield '</div>';
};
