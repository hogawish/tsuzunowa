type Cell = string | number | boolean | null | undefined;

// Spreadsheets run a cell that starts with one of these as a formula. Some
// also accept the full-width forms, or skip leading spaces.
const formula = /^\s*[=+\-@＝＋－＠]|^[\t\r\n]/;

const cell = (value: Cell) => {
  const text = value === null || value === undefined ? '' : String(value);
  const safe = formula.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) || safe !== safe.trim()
    ? `"${safe.replaceAll('"', '""')}"`
    : safe;
};

/** The mark at the start lets spreadsheets read names that are not ASCII. */
export const toCsv = (header: string[], rows: Cell[][]) =>
  '\uFEFF' +
  [header, ...rows].map((row) => row.map(cell).join(',') + '\r\n').join('');
