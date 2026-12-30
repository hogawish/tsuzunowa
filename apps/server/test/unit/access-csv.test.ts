import { expect, it } from 'vitest';

import { toCsv } from '@colanode/server/lib/access-monitor/csv';

const cells = (value: string) =>
  toCsv(['Name'], [[value]])
    .slice('\uFEFFName\r\n'.length)
    .slice(0, -2);

it('does not let a spreadsheet run a name as a formula', () => {
  for (const start of ['=', '+', '-', '@', '＝', '＋', '－', '＠'])
    expect(cells(`${start}SUM(A1)`)).toBe(`'${start}SUM(A1)`);
  expect(cells(' =1')).toBe(`' =1`);
  expect(cells('\t=1')).toContain(`'\t=1`);
  expect(cells('\r=1')).toContain(`'\r=1`);
  expect(cells('=1,"a"')).toBe(`"'=1,""a"""`);
});

it('keeps ordinary names as they are, and quotes separators', () => {
  expect(cells('Plan 2 = done')).toBe('Plan 2 = done');
  expect(cells('設計')).toBe('設計');
  expect(cells('a,b')).toBe('"a,b"');
  expect(cells('a\nb')).toBe('"a\nb"');
  expect(toCsv(['A', 'B'], [[null, undefined]])).toBe('\uFEFFA,B\r\n,\r\n');
});
