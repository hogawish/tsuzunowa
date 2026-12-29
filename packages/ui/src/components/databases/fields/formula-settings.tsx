import { useMemo, useRef } from 'react';

import {
  canFormulaRead,
  compareString,
  FormulaError,
  formulaErrors,
  formulaFunctions,
  formulaResultTypes,
  getFormulaLabels,
  readWrittenFormula,
  SpecialId,
  type FieldAttributes,
  type FormulaResultType,
} from '@colanode/core';
import { Field, FieldLabel } from '@colanode/ui/components/ui/field';
import { Textarea } from '@colanode/ui/components/ui/textarea';
import { useDatabase } from '@colanode/ui/contexts/database';
import { formulaResultNames } from '@colanode/ui/lib/rollups';

export type FormulaSettingsValue = {
  /** As written, with the names of the fields. */
  text: string;
  resultType: FormulaResultType;
};

export const useFormulaLabels = () => {
  const { fields, nameField } = useDatabase();
  return useMemo(
    () => getFormulaLabels(fields, nameField?.name ?? 'Name'),
    [fields, nameField]
  );
};

/** The text to save, or what is wrong with it. Nothing is calculated here. */
export const checkFormula = (
  text: string,
  fields: readonly FieldAttributes[],
  labels: ReadonlyMap<string, string>,
  fieldId?: string
): { expression: string } | { error: string } => {
  try {
    return {
      expression: readWrittenFormula(
        text,
        Object.fromEntries(fields.map((field) => [field.id, field])),
        labels,
        fieldId
      ),
    };
  } catch (error) {
    if (!(error instanceof FormulaError)) throw error;
    return {
      error:
        formulaErrors[error.code] + (error.detail ? `: ${error.detail}` : ''),
    };
  }
};

const selectClassName =
  'h-9 w-full rounded-md border border-input bg-background px-2 text-sm';

export const FormulaSettings = ({
  value,
  onChange,
  labels,
  fieldId,
}: {
  value: FormulaSettingsValue;
  onChange: (value: FormulaSettingsValue) => void;
  labels: ReadonlyMap<string, string>;
  /** The field it is for, unless that is a new one. */
  fieldId?: string;
}) => {
  const database = useDatabase();
  const input = useRef<HTMLTextAreaElement>(null);
  const readable = [
    SpecialId.Name,
    ...database.fields
      .filter((field) => canFormulaRead(field) && field.id !== fieldId)
      .sort((a, b) => compareString(a.index, b.index))
      .map((field) => field.id),
  ];
  const checked = checkFormula(value.text, database.fields, labels, fieldId);

  /** Puts a text where the cursor is, and the cursor some way into it. */
  const insert = (added: string, cursor = added.length) => {
    const { selectionStart: from, selectionEnd: to } = input.current!;
    onChange({
      ...value,
      text: value.text.slice(0, from) + added + value.text.slice(to),
    });
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(from + cursor, from + cursor);
    });
  };

  return (
    <>
      <Field>
        <FieldLabel htmlFor="formula-text">Formula</FieldLabel>
        <Textarea
          id="formula-text"
          ref={input}
          className="font-mono"
          spellCheck={false}
          autoCapitalize="off"
          value={value.text}
          aria-invalid={value.text.trim() !== '' && 'error' in checked}
          aria-describedby="formula-message"
          onChange={(event) => onChange({ ...value, text: event.target.value })}
        />
        <p
          id="formula-message"
          role="status"
          className="min-h-5 text-sm text-destructive"
        >
          {value.text.trim() !== '' && 'error' in checked && checked.error}
        </p>
        <div className="flex gap-2">
          <select
            aria-label="Insert a field"
            className={selectClassName}
            value=""
            onChange={(event) => insert(`[${event.target.value}]`)}
          >
            <option value="" disabled>
              Insert a field
            </option>
            {readable.map((id) => (
              <option key={id} value={labels.get(id)}>
                {labels.get(id)}
              </option>
            ))}
          </select>
          <select
            aria-label="Insert a function"
            className={selectClassName}
            value=""
            onChange={(event) =>
              insert(`${event.target.value}()`, event.target.value.length + 1)
            }
          >
            <option value="" disabled>
              Insert a function
            </option>
            {Object.keys(formulaFunctions).map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </div>
      </Field>
      <Field>
        <FieldLabel htmlFor="formula-type">Result</FieldLabel>
        <select
          id="formula-type"
          className={selectClassName}
          value={value.resultType}
          // The filters and sorts of the views depend on it.
          disabled={!!fieldId}
          onChange={(event) =>
            onChange({
              ...value,
              resultType: event.target.value as FormulaResultType,
            })
          }
        >
          {formulaResultTypes.map((type) => (
            <option key={type} value={type}>
              {formulaResultNames[type]}
            </option>
          ))}
        </select>
      </Field>
      <details className="text-sm">
        <summary className="cursor-pointer">How to write a formula</summary>
        <div className="mt-2 max-h-48 space-y-2 overflow-y-auto text-muted-foreground">
          <p>
            Use + - * / for numbers, &amp; to join texts, and = &lt;&gt; &lt;
            &gt; &lt;= &gt;= to compare. Put texts between &quot; &quot;. Add a
            number to a date to move it by days, or take one date from another.
          </p>
          <dl className="space-y-1">
            {Object.entries(formulaFunctions).map(([name, [args, gives]]) => (
              <div key={name}>
                <dt className="font-mono text-xs text-foreground">
                  {name}({args})
                </dt>
                <dd>{gives}</dd>
              </div>
            ))}
          </dl>
        </div>
      </details>
    </>
  );
};
