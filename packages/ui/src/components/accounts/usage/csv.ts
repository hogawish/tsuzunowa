export type CsvCell = string | number | null | undefined;

/** An empty cell stands for something that was not measured. */
export const toCsv = (rows: CsvCell[][]) =>
  rows
    .map((row) =>
      row
        .map((cell) => {
          if (cell === null || cell === undefined) return '';
          if (typeof cell === 'number') return String(cell);
          // A spreadsheet would run a name that starts like a formula.
          const text = /^[=+\-@\t\r]/.test(cell) ? "'" + cell : cell;
          return /[",\r\n]/.test(text)
            ? '"' + text.replaceAll('"', '""') + '"'
            : text;
        })
        .join(',')
    )
    .join('\r\n') + '\r\n';

/** UTC in a form that spreadsheets read as a date. */
export const csvTime = (at: string | null) =>
  at && at.slice(0, 19).replace('T', ' ');

export const saveBlob = (name: string, blob: Blob) => {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};

export const saveCsv = (name: string, rows: CsvCell[][]) =>
  saveBlob(
    `${name}-${new Date().toISOString().slice(0, 10)}.csv`,
    // Spreadsheets need the mark for names that are not ASCII.
    new Blob(['\uFEFF', toCsv(rows)], { type: 'text/csv;charset=utf-8' })
  );
