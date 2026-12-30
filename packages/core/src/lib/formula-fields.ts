import { readFieldCell } from './field-conversion';
import {
  FormulaDate,
  FormulaError,
  formulaResultTypes,
  getFormulaFieldIds,
  mapFormulaFields,
  parseFormula,
  type FormulaErrorCode,
  type FormulaResultType,
  type FormulaTree,
  type FormulaValue,
} from './formulas';
import { SpecialId } from './id';
import { compareString } from './utils';
import type {
  FieldAttributes,
  FieldType,
  RollupFieldAttributes,
} from '../registry/nodes/field';
import type { FieldValue } from '../registry/nodes/field-value';

/** What stands between the fields of a database and the calculator. */

type Fields = Readonly<Record<string, FieldAttributes>>;

export type FormulaFieldAttributes = RollupFieldAttributes & {
  expression: string;
};

export const isFormula = (
  field: FieldAttributes | undefined
): field is FormulaFieldAttributes =>
  field?.type === 'rollup' && typeof field.expression === 'string';

/** A formula is saved as a rollup, and is something else to everybody. */
export type FieldKind = FieldType | 'formula';

export const getFieldKind = (field: FieldAttributes): FieldKind =>
  isFormula(field) ? 'formula' : field.type;

export const getFormulaType = (
  field: Pick<RollupFieldAttributes, 'resultType'>
): FormulaResultType =>
  formulaResultTypes.find((type) => type === field.resultType) ?? 'text';

/** The type of field that holds the same values as this one shows. */
export const getShownType = (field: FieldAttributes): FieldType =>
  isFormula(field)
    ? getFormulaType(field)
    : field.type === 'rollup'
      ? 'number'
      : field.type;

const inputTypes: readonly FieldType[] = [
  'boolean',
  'date',
  'email',
  'number',
  'phone',
  'rollup',
  'select',
  'text',
  'url',
];

export const canFormulaRead = (field: FieldAttributes): boolean =>
  inputTypes.includes(field.type);

export type ParsedFormula =
  | { tree: FormulaTree; error?: undefined }
  | { tree?: undefined; error: FormulaErrorCode };

export const readExpression = (expression: string): ParsedFormula => {
  try {
    return { tree: parseFormula(expression) };
  } catch (error) {
    if (error instanceof FormulaError) return { error: error.code };
    throw error;
  }
};

/** What a row holds in a field, for the calculator. */
export const readFormulaInput = (
  field: FieldAttributes,
  values: Readonly<Record<string, FieldValue>>
): FormulaValue => {
  const { value, original } = readFieldCell(values, field);
  // The cell shows it. Taken for nothing, it would make a wrong result look
  // like any other.
  if (original !== null && canFormulaRead(field))
    throw new FormulaError('unconverted');
  const text =
    typeof value?.value === 'string' && value.value ? value.value : null;
  switch (field.type) {
    case 'number':
      return value?.type === 'number' ? value.value : null;
    case 'boolean':
      return value?.type === 'boolean' && value.value;
    case 'date':
      return FormulaDate.read(text);
    case 'select':
      return (text && field.options?.[text]?.name) || null;
    case 'email':
    case 'phone':
    case 'text':
    case 'url':
      return text;
    default:
      throw new FormulaError('field');
  }
};

/** The formulas that a formula reads, however far, and all they read. */
export const findFormulaReads = (
  fields: Fields
): Map<string, { parsed: ParsedFormula; all: ReadonlySet<string> }> => {
  const parsed = new Map(
    Object.values(fields)
      .filter(isFormula)
      .map((field) => [field.id, readExpression(field.expression)])
  );
  const reads = (id: string) => {
    const tree = parsed.get(id)?.tree;
    return tree ? getFormulaFieldIds(tree) : [];
  };
  return new Map(
    [...parsed].map(([id, formula]) => {
      const all = new Set(reads(id));
      // A set is walked over what is added on the way too.
      for (const next of all) for (const read of reads(next)) all.add(read);
      return [id, { parsed: formula, all }];
    })
  );
};

const DELETED_FIELD = 'Deleted field';

/**
 * How people write the fields, by id. Two fields of one name are told apart,
 * and a name cannot have the brackets that go around it.
 */
export const getFormulaLabels = (
  fields: readonly FieldAttributes[],
  nameLabel: string
): Map<string, string> => {
  const labels = new Map<string, string>();
  const used = new Set([DELETED_FIELD.toLowerCase()]);
  const add = (id: string, name: string) => {
    const plain = name.replaceAll('[', '(').replaceAll(']', ')').trim() || id;
    let label = plain;
    for (let count = 2; used.has(label.toLowerCase()); count++)
      label = `${plain} (${count})`;
    used.add(label.toLowerCase());
    labels.set(id, label);
  };
  add(SpecialId.Name, nameLabel);
  for (const field of [...fields].sort((a, b) =>
    compareString(a.index, b.index)
  ))
    add(field.id, field.name);
  return labels;
};

/** The saved text with the names that the fields have now. */
export const showFormula = (
  expression: string,
  labels: ReadonlyMap<string, string>
): string =>
  mapFormulaFields(expression, (id) => labels.get(id) ?? DELETED_FIELD);

/**
 * Turns what somebody wrote into the text to save. Throws a `FormulaError` that
 * says what is wrong. It is read and never run.
 */
export const readWrittenFormula = (
  text: string,
  fields: Fields,
  labels: ReadonlyMap<string, string>,
  /** The field it is for, unless that is a new one. */
  fieldId?: string
): string => {
  const ids = new Map(
    [...labels].map(([id, label]) => [label.toLowerCase(), id])
  );
  const expression = mapFormulaFields(text.trim(), (label) => {
    const id = ids.get(label.trim().toLowerCase());
    const field = id === undefined ? undefined : fields[id];
    if (!id || (id !== SpecialId.Name && !(field && canFormulaRead(field))))
      throw new FormulaError('field', label);
    return id;
  });
  parseFormula(expression);
  if (fieldId) {
    const field = {
      id: fieldId,
      type: 'rollup' as const,
      name: '',
      index: '',
      expression,
    };
    const all = findFormulaReads({ ...fields, [fieldId]: field }).get(fieldId);
    if (all?.all.has(fieldId)) throw new FormulaError('cycle');
  }
  return expression;
};
