// How a column's values are carried when its type is changed.
//
// The changed column gets a new ID, and the values it held stay in each record
// under the old one. `previous` on the column says which IDs those are. The
// new values are written beside the old ones, so a device that was offline
// during the change still has somewhere to put what it wrote.
import {
  readCheckboxText,
  readGroupedNumberText,
  readDateText,
} from '@colanode/core/lib/cell-text';
import { generateId, IdType } from '@colanode/core/lib/id';
import { generateFractionalIndex } from '@colanode/core/lib/nodes';
import {
  convertibleFieldTypes,
  type ConvertibleFieldType,
  type FieldAttributes,
  type FieldType,
  type FieldVersion,
  type SelectOptionAttributes,
} from '@colanode/core/registry/nodes/field';
import type { FieldValue } from '@colanode/core/registry/nodes/field-value';

export type ConvertibleField = Extract<
  FieldAttributes,
  { type: ConvertibleFieldType }
>;
type FieldValues = Readonly<Record<string, FieldValue | undefined>>;
type Options = Record<string, SelectOptionAttributes>;

/** A select with more options than this cannot be read or scrolled. */
export const maxConvertedOptions = 500;
const maxOptionName = 100;

const optionColors = [
  'gray',
  'brown',
  'orange',
  'yellow',
  'green',
  'blue',
  'purple',
  'pink',
  'red',
];

export const isConvertibleFieldType = (
  type: FieldType
): type is ConvertibleFieldType =>
  (convertibleFieldTypes as readonly string[]).includes(type);

export const isConvertibleField = (
  field: FieldAttributes
): field is ConvertibleField => isConvertibleFieldType(field.type);

const isSelect = (type: FieldType) =>
  type === 'select' || type === 'multi_select';

const previousOf = (field: FieldAttributes): readonly FieldVersion[] =>
  isConvertibleField(field) ? (field.previous ?? []) : [];

/** The column as one entry of another column's history. */
const versionOf = (field: ConvertibleField, zone?: string): FieldVersion => ({
  id: field.id,
  type: field.type,
  ...('options' in field && field.options ? { options: field.options } : {}),
  ...(zone ? { zone } : {}),
});

/** Every version of the column, oldest first, ending with what it is now. */
const chainOf = (field: ConvertibleField): FieldVersion[] => [
  ...previousOf(field),
  versionOf(field),
];

const optionKey = (name: string) => name.trim().normalize('NFC');

/** Finds options by name, and makes the missing ones when asked to. */
export class OptionNames {
  private readonly ids = new Map<string, string>();
  private last: string | null = null;
  public added = 0;

  constructor(
    public readonly options: Options,
    private readonly create = false
  ) {
    const sorted = Object.values(options).sort((a, b) =>
      a.index < b.index ? -1 : a.index > b.index ? 1 : 0
    );
    for (const option of sorted) {
      const key = optionKey(option.name);
      if (!this.ids.has(key)) this.ids.set(key, option.id);
      this.last = option.index;
    }
  }

  public has(id: string) {
    return Object.hasOwn(this.options, id);
  }

  public find(name: string) {
    const key = optionKey(name);
    const known = this.ids.get(key);
    if (known || !this.create) return known;
    const id = generateId(IdType.SelectOption);
    const index = generateFractionalIndex(this.last, null);
    const color = optionColors[this.ids.size % optionColors.length]!;
    this.options[id] = { id, name: key, color, index };
    this.ids.set(key, id);
    this.last = index;
    this.added += 1;
    return id;
  }
}

/** The text a cell shows, or null when it shows nothing. */
export const fieldValueText = (
  field: Pick<FieldVersion, 'options'> & { type: FieldType },
  value: FieldValue | undefined
): string | null => {
  if (!value) return null;
  if (value.type === 'boolean') return value.value ? 'Yes' : 'No';
  if (value.type === 'number') return String(value.value);
  if (value.type === 'string_array') {
    const names = isSelect(field.type)
      ? value.value.flatMap((id) => field.options?.[id]?.name ?? [])
      : value.value;
    return names.length ? names.join(', ') : null;
  }
  if (isSelect(field.type)) return field.options?.[value.value]?.name ?? null;
  if (field.type === 'date') {
    const date = new Date(value.value);
    return Number.isFinite(date.getTime())
      ? date.toISOString().slice(0, 10)
      : value.value || null;
  }
  return value.value.trim() ? value.value : null;
};

type Conversion =
  | { status: 'empty' }
  | { status: 'converted'; value: FieldValue }
  | { status: 'unconverted' };
const empty: Conversion = { status: 'empty' };
const unconverted: Conversion = { status: 'unconverted' };
const converted = (value: FieldValue): Conversion => ({
  status: 'converted',
  value,
});

const optionNames = (type: ConvertibleFieldType, text: string) =>
  type === 'text' || type === 'url' || type === 'email' || type === 'phone'
    ? text.split(/[,、\r\n]/)
    : [text];

/** Reads one value of one type as another. */
const convertValue = (
  from: FieldVersion,
  value: FieldValue | undefined,
  to: Pick<FieldVersion, 'type'>,
  options: OptionNames,
  zone?: string
): Conversion => {
  const text = fieldValueText(from, value);
  if (!value || text === null) return empty;
  const trimmed = text.trim();

  switch (to.type) {
    case 'text':
      return converted({ type: 'text', value: text });
    case 'url':
    case 'email':
    case 'phone':
      return converted({ type: 'string', value: trimmed });
    case 'number': {
      const number =
        value.type === 'boolean'
          ? Number(value.value)
          : from.type === 'date'
            ? undefined
            : readGroupedNumberText(trimmed);
      return number === undefined
        ? unconverted
        : converted({ type: 'number', value: number });
    }
    case 'date': {
      if (from.type === 'date') return converted(value);
      const date = readDateText(trimmed, zone);
      return date ? converted({ type: 'string', value: date }) : unconverted;
    }
    case 'boolean': {
      const checked =
        value.type === 'number'
          ? value.value === 1 || (value.value === 0 ? false : undefined)
          : readCheckboxText(trimmed);
      return checked === undefined
        ? unconverted
        : converted({ type: 'boolean', value: checked });
    }
    case 'select':
    case 'multi_select': {
      const many = to.type === 'multi_select';
      const picked =
        value.type === 'string_array'
          ? value.value.filter((id) => from.options?.[id])
          : from.type === 'select' && value.type === 'string'
            ? [value.value]
            : null;
      const names = picked
        ? picked.map((id) => from.options![id]!.name)
        : (many ? optionNames(from.type, text) : [text])
            .map(optionKey)
            .filter(Boolean);
      if (!names.length) return unconverted;
      if (!many && names.length > 1) return unconverted;
      if (
        !picked &&
        names.some((name) => name.length > maxOptionName || /[\r\n]/.test(name))
      )
        return unconverted;
      const ids = names.map((name, index) =>
        picked && options.has(picked[index]!)
          ? picked[index]
          : options.find(name)
      );
      if (ids.some((id) => !id)) return unconverted;
      const unique = [...new Set(ids as string[])];
      return converted(
        many
          ? { type: 'string_array', value: unique }
          : { type: 'string', value: unique[0]! }
      );
    }
  }
};

const sameValue = (a: FieldValue | undefined, b: FieldValue | undefined) => {
  if (!a || !b) return !a && !b;
  if (a.type !== b.type) return false;
  if (a.type !== 'string_array') return a.value === b.value;
  const other = b.value as string[];
  return (
    a.value.length === other.length &&
    a.value.every((id, index) => id === other[index])
  );
};

const optionReaders = new WeakMap<Options, OptionNames>();
const noOptions = new OptionNames({});
const readOptions = (field: FieldVersion) => {
  if (!field.options) return noOptions;
  let reader = optionReaders.get(field.options);
  if (!reader) {
    reader = new OptionNames(field.options);
    optionReaders.set(field.options, reader);
  }
  return reader;
};

type Shown = { field: FieldVersion; value: FieldValue } | null;

/** What a row held right before each version, and whether it was left alone. */
const walk = (values: FieldValues, chain: readonly FieldVersion[]) => {
  let shown: Shown = null;
  return chain.map((field, index) => {
    const before = shown;
    const own = values[field.id];
    const zone = chain[index - 1]?.zone;
    const expected = before
      ? convertValue(
          before.field,
          before.value,
          field,
          readOptions(field),
          zone
        )
      : empty;
    const untouched = sameValue(
      own,
      expected.status === 'converted' ? expected.value : undefined
    );
    // Emptying a cell takes the earlier values away as well, so one that is
    // still there without a newer one was not converted, or not yet.
    shown = own ? { field, value: own } : before;
    return { untouched, shown };
  });
};

/** What a cell holds, for anything that shows it or writes it out. */
export type FieldCell = {
  /** The value in the column's own type. */
  value: FieldValue | undefined;
  /** The value as text, or null when there is none. */
  text: string | null;
  /** What it held under an earlier type, when it has no value in this one. */
  original: string | null;
};

/**
 * Reads a cell, with the original text when its type was changed. A device can
 * see the new column before the converted value of a row has reached it, so an
 * earlier value is shown even if this type could hold it.
 */
export const readFieldCell = (
  values: FieldValues,
  field: FieldAttributes
): FieldCell => {
  const value = values[field.id];
  const text = isConvertibleField(field) ? fieldValueText(field, value) : null;
  const original = value ? null : lastEarlier(values, field);
  return {
    value,
    text,
    original: original && fieldValueText(original.field, original.value),
  };
};

/** The newest value a row has from before the column's last change of type. */
const lastEarlier = (values: FieldValues, field: FieldAttributes): Shown => {
  const version = previousOf(field).findLast(({ id }) => values[id]);
  return version ? { field: version, value: values[version.id]! } : null;
};

/** Whether a row has an earlier value that this type cannot hold. */
const holdsOriginal = (values: FieldValues, field: FieldAttributes) => {
  const earlier = lastEarlier(values, field);
  return (
    !!earlier &&
    isConvertibleField(field) &&
    convertValue(earlier.field, earlier.value, field, readOptions(field))
      .status === 'unconverted'
  );
};

/** The IDs a column's earlier values are under. */
export const previousFieldIds = (field: FieldAttributes) =>
  previousOf(field).map(({ id }) => id);

/**
 * Empties a cell, with what it held under earlier types. An original that
 * could not be converted is only uncovered when a value was entered over it,
 * so that it is never lost by the way. Emptying the cell again removes it.
 */
export const clearCell = (
  values: Record<string, FieldValue>,
  id: string,
  field: FieldAttributes | undefined
) => {
  const covered = !!values[id];
  delete values[id];
  if (!field || (covered && holdsOriginal(values, field))) return;
  for (const earlier of previousFieldIds(field)) delete values[earlier];
};

/**
 * The column after its type is changed. A type it has had before gets that
 * column's ID back, and with it the values as they were.
 */
export const planFieldChange = (
  field: ConvertibleField,
  type: ConvertibleFieldType,
  newId: string,
  zone?: string
): ConvertibleField => {
  const history = previousOf(field);
  const again = history.findLast((version) => version.type === type);
  const id = again?.id ?? newId;
  const planned: ConvertibleField = {
    id,
    type,
    name: field.name,
    index: field.index,
    previous: [
      ...history.filter((version) => version.id !== id),
      versionOf(field, type === 'date' ? zone : undefined),
    ],
  };
  if (planned.type === 'select' || planned.type === 'multi_select') {
    // The options it had the last time it was a select keep their names,
    // colours and order. Those it has now are the newer ones.
    const earlier = history.findLast((version) => isSelect(version.type));
    planned.options = {
      ...earlier?.options,
      ...('options' in field ? field.options : undefined),
    };
  }
  return planned;
};

export type RowConversion = {
  status: 'empty' | 'converted' | 'unconverted';
  /** What to store under the new ID. Undefined leaves nothing there. */
  value: FieldValue | undefined;
};

/** Converts one row. `options` collects the options a select needs. */
export const convertRow = (
  values: FieldValues,
  from: ConvertibleField,
  to: ConvertibleField,
  options: OptionNames
): RowConversion => {
  const chain = chainOf(from);
  const steps = walk(values, chain);
  const shown = steps.at(-1)!.shown;
  const back = chain.findIndex(({ id }) => id === to.id);
  if (back >= 0 && steps.slice(back + 1).every((step) => step.untouched)) {
    const value = values[to.id];
    if (value) return { status: 'converted', value };
  }
  if (!shown) return { status: 'empty', value: undefined };
  const zone = previousOf(to).at(-1)?.zone;
  const result = convertValue(shown.field, shown.value, to, options, zone);
  return {
    status: result.status,
    value: result.status === 'converted' ? result.value : undefined,
  };
};

/**
 * What to add to a record after a device wrote it under a column's old ID,
 * because it was offline when the type changed or has not reloaded since.
 * Null takes the value away. A value somebody has set under the new type in
 * the meantime is left as it is.
 */
export const carryLateValues = (
  before: FieldValues,
  after: FieldValues,
  fields: Readonly<Record<string, FieldAttributes>>
): Record<string, FieldValue | null> => {
  const changes: Record<string, FieldValue | null> = {};
  for (const field of Object.values(fields)) {
    if (!isConvertibleField(field) || !field.previous?.length) continue;
    if (before[field.id] && !after[field.id]) {
      // Emptied by a version that does not know about the earlier values.
      if (holdsOriginal(after, field)) continue;
      for (const { id } of field.previous) if (after[id]) changes[id] = null;
      continue;
    }
    if (!sameValue(before[field.id], after[field.id])) continue;
    const late = field.previous.findLastIndex(
      ({ id }) => !sameValue(before[id], after[id])
    );
    if (late < 0) continue;
    const chain = chainOf(field);
    const steps = walk(before, chain).slice(late + 1);
    if (before[field.id] && !steps.every((step) => step.untouched)) continue;
    // Read on from the version that was written, as the change itself did.
    let shown: Shown = walk(after, chain.slice(0, late + 1)).at(-1)!.shown;
    for (let index = late + 1; index < chain.length; index += 1) {
      const version = chain[index]!;
      const result = shown
        ? convertValue(
            shown.field,
            shown.value,
            version,
            readOptions(version),
            chain[index - 1]!.zone
          )
        : empty;
      const value = result.status === 'converted' ? result.value : undefined;
      if (!sameValue(after[version.id], value))
        changes[version.id] = value ?? null;
      if (result.status !== 'unconverted')
        shown = value ? { field: version, value } : null;
    }
  }
  return changes;
};

/**
 * What a cell held, as the column is now. A value from before a change of type
 * is read as the change reads it, and stays under its earlier ID when this
 * type cannot hold it.
 */
export const readCellAsNow = (
  values: FieldValues,
  field: FieldAttributes
): Record<string, FieldValue> => {
  const own = values[field.id];
  if (own) return { [field.id]: own };
  if (!isConvertibleField(field)) return {};
  const chain = chainOf(field);
  const at = chain.findLastIndex(({ id }) => values[id]);
  if (at < 0) return {};
  let shown = { field: chain[at]!, value: values[chain[at]!.id]! };
  for (let index = at + 1; index < chain.length; index += 1) {
    const version = chain[index]!;
    const result = convertValue(
      shown.field,
      shown.value,
      version,
      readOptions(version),
      chain[index - 1]!.zone
    );
    if (result.status === 'empty') return {};
    if (result.status === 'converted')
      shown = { field: version, value: result.value };
  }
  return { [shown.field.id]: shown.value };
};

/** Puts back what `readCellAsNow` read. */
export const writeCell = (
  values: Record<string, FieldValue>,
  field: FieldAttributes,
  cell: Readonly<Record<string, FieldValue>>
) => {
  // An earlier value would show again under an empty cell, and a later one
  // would hide an original.
  for (const id of [field.id, ...previousFieldIds(field).reverse()]) {
    if (cell[id]) {
      values[id] = cell[id];
      return;
    }
    delete values[id];
  }
};

/** What a column was before, each as a column of its own. */
export const previousFields = (field: FieldAttributes): FieldAttributes[] =>
  previousOf(field).map(
    ({ zone: _zone, ...version }) =>
      ({ ...version, name: field.name, index: field.index }) as FieldAttributes
  );
