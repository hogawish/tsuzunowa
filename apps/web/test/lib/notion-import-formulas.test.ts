import { expect, it } from 'vitest';

import { parseFormula, runFormula, type FormulaValue } from '@colanode/core';
import { convertNotionFormula } from '@colanode/ui/lib/notion-import-formulas';

const columns = {
  Hours: 'number',
  Planned: 'number',
  Note: 'text',
  Status: 'text',
  Start: 'date',
  End: 'date',
  Done: 'boolean',
} as const;

const convert = (expression: string) => {
  const find = (name: string) =>
    Object.hasOwn(columns, name)
      ? { fieldId: name, type: columns[name as keyof typeof columns] }
      : undefined;
  return convertNotionFormula(expression, {
    byName: find,
    byId: (id) => find(id === 'a:b' ? 'Hours' : id),
  });
};

const run = (expression: string, row: Record<string, FormulaValue>) => {
  const result = convert(expression);
  if ('problems' in result) return result;
  return runFormula(
    parseFormula(result.expression),
    (id) => row[id] ?? (id === 'Done' ? false : null)
  );
};

it.each<[string, string, string]>([
  ['prop("Hours") + 1', '[Hours] + 1', 'number'],
  ['prop("Note") + 1', '[Note] & 1', 'text'],
  ['add(prop("Hours"), 1)', '[Hours] + 1', 'number'],
  ['prop("Hours").add(1)', '[Hours] + 1', 'number'],
  // The ID of a column, which Notion writes as part of an address.
  ['{{notion:block_property:a%3Ab:0:1}} / 8', '[Hours] / 8', 'number'],
  [
    '2 * (prop("Hours") + 1) - (1 - 2)',
    '2 * ([Hours] + 1) - (1 - 2)',
    'number',
  ],
  // By a word, a sign and a mark.
  [
    'not prop("Done") and true || false',
    'OR(AND(NOT([Done]), TRUE), FALSE)',
    'boolean',
  ],
  ['prop("Done") ? "yes" : "no"', 'IF([Done], "yes", "no")', 'text'],
  ['empty(prop("Hours"))', '[Hours] = 0', 'boolean'],
  ['empty(prop("Note"))', 'ISBLANK([Note])', 'boolean'],
  ['prop("Status") == "済"', '[Status] = "済"', 'boolean'],
  ['prop("Status") == "Done"', 'EXACT([Status], "Done")', 'boolean'],
  [
    'ifs(prop("Hours") > 8, "long", prop("Hours") > 4, "half", "short")',
    'IFS([Hours] > 8, "long", [Hours] > 4, "half", TRUE, "short")',
    'text',
  ],
  [
    'lets(a, prop("Hours") * 2, b, a + 1, /* both */ a + b)',
    '[Hours] * 2 + ([Hours] * 2 + 1)',
    'number',
  ],
  ['"say \\"hi\\"\\n" + format(1.5)', '"say ""hi""\n" & (1.5 & "")', 'text'],
  ['"C:\\files\\\\new\\n"', '"C:\\files\\new\n"', 'text'],
  [
    'prop("Hours") / prop("Planned")',
    'IF([Planned] = 0, IF(FALSE, 0), [Hours] / [Planned])',
    'number',
  ],
  [
    'round(100 * prop("Hours") / prop("Planned")) / 100',
    'IF([Planned] = 0, IF(FALSE, 0), ROUND(100 * [Hours] / [Planned], 0) / 100)',
    'number',
  ],
  [
    'if(prop("Done"), prop("Hours") / prop("Planned"), 1)',
    'IF([Done], IF([Planned] = 0, IF(FALSE, 0), [Hours] / [Planned]), 1)',
    'number',
  ],
  ['style(prop("Note"), "b", "red")', '[Note]', 'text'],
  ['day(prop("Start"))', 'WEEKDAY([Start], 2)', 'number'],
  [
    'dateBetween(prop("End"), prop("Start"), "days")',
    'DAYS([End], [Start])',
    'number',
  ],
  [
    'if(prop("Done"), prop("Start"), prop("End"))',
    'IF([Done], [Start], [End])',
    'date',
  ],
])('writes %s as one of ours', (written, expression, resultType) => {
  expect(convert(written)).toMatchObject({ expression, resultType });
});

it.each<[string, string, string]>([
  ['prop("Gone") + 1', 'column', 'Gone'],
  ['now()', 'time', 'now'],
  ['prop("Hours").timestamp()', 'time', 'timestamp'],
  [
    'dateBetween(prop("End"), prop("Start"), "minutes")',
    'time',
    'dateBetween minutes',
  ],
  ['[1, 2].map(current * 2).sum()', 'list', 'map'],
  ['replaceAll(prop("Note"), "a", "b")', 'function', 'replaceAll'],
  // An empty day and a text of it are written differently here.
  ['prop("Note") + prop("Start")', 'type', 'text'],
  ['prop("Note") * 2', 'type', '*'],
  ['if(prop("Hours"), 1, 2)', 'type', 'if'],
  ['prop("Note") > "b"', 'type', 'larger'],
  ['prop("Hours") +', 'syntax', 'the end'],
  ['prop("Hours") $ 2', 'syntax', '$ 2'],
  ['constructor(1)', 'function', 'constructor'],
  [`"${'a'.repeat(3000)}"`, 'length', '3002'],
])('says why it leaves %s', (written, reason, detail) => {
  expect(convert(written)).toMatchObject({
    problems: expect.arrayContaining([{ reason, detail }]),
  });
});

it('gives what the formula gave there', () => {
  expect(run('prop("Hours") % 3', { Hours: 7 })).toBe(1);
  expect(run('prop("Hours") % 3', { Hours: -7 })).toBe(-1);
  expect(run('ceil(prop("Hours") / 2)', { Hours: 5 })).toBe(3);
  expect(run('"" + prop("Hours")', {})).toBe('');
  expect(run('format(prop("Done"))', { Done: true })).toBe('true');
  expect(run('if(empty(prop("Hours")), empty(), 1)', { Hours: 0 })).toBeNull();
});

it('gives every reason it finds', () => {
  const result = convert('prop("Gone") + now() + prop("Lost")');
  expect(result).toMatchObject({ problems: { length: 3 } });
});
