// How the text of a cell is read as another type. The import of a Notion
// export and a change of a column's type both use this, so the same text means
// the same thing in either.

const englishMonths = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
];

/** How far a zone is from UTC at an instant, in milliseconds. */
function zoneOffset(zone: string, at: number) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(at));
  const part = (type: string) =>
    Number(parts.find((entry) => entry.type === type)?.value);
  return (
    Date.UTC(
      part('year'),
      part('month') - 1,
      part('day'),
      part('hour'),
      part('minute'),
      part('second')
    ) - at
  );
}

/**
 * The instant a wall clock named, in a zone. The offset is asked for twice:
 * the first answer is the offset at the wrong instant, and the two differ
 * across a change of clock.
 */
function instantInZone(wall: string, zone: string) {
  const guess = Date.parse(wall + 'Z');
  if (!Number.isFinite(guess)) return undefined;
  const instant = guess - zoneOffset(zone, guess - zoneOffset(zone, guess));
  return Number.isFinite(instant) ? new Date(instant).toISOString() : undefined;
}

/** A time of day with nothing after it to say which clock it is. */
export const zonelessTime = (raw: string) =>
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(raw.trim());

/**
 * Reads one day or instant as an ISO string. `zone` says which clock a time of
 * day without a zone was read on. Left out, the clock of this machine.
 */
export function readDateText(raw: string, zone?: string) {
  const named = raw.match(/^@?\s*([a-z]+)\s+(\d{1,2}),\s*(\d{4})$/i);
  if (named) {
    const month = named[1]!.toLowerCase();
    const index = englishMonths.findIndex(
      (name) => month === name || month === name.slice(0, 3)
    );
    if (index < 0) return undefined;
    raw = `${named[3]}-${String(index + 1).padStart(2, '0')}-${named[2]!.padStart(2, '0')}`;
  }
  // Notion writes a time of day with no zone after it, as the wall clock the
  // workspace showed: 2026-03-27T17:42. Refused, the whole column falls back
  // to text; read as UTC, every such cell moves by the offset. It is read
  // where the import runs, which is where the workspace it came from is.
  if (
    !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/.test(
      raw
    )
  )
    return undefined;
  const day = new Date(raw.slice(0, 10) + 'T00:00:00Z');
  if (
    !Number.isFinite(day.getTime()) ||
    day.toISOString().slice(0, 10) !== raw.slice(0, 10)
  )
    return undefined;
  if (zone && zonelessTime(raw)) return instantInZone(raw, zone);
  const date = new Date(raw);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

export const readNumberText = (value: string) => {
  const number = Number(value);
  return /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value) &&
    Number.isFinite(number) &&
    (!Number.isInteger(number) || Number.isSafeInteger(number))
    ? number
    : undefined;
};

export const readCheckboxText = (value: string) =>
  /^(true|yes)$/i.test(value)
    ? true
    : /^(false|no)$/i.test(value)
      ? false
      : undefined;

/** The same, for a number written with a comma before every three digits. */
export const readGroupedNumberText = (value: string) =>
  readNumberText(
    /^[+-]?[1-9]\d{0,2}(?:,\d{3})+(?:\.\d+)?$/.test(value)
      ? value.replaceAll(',', '')
      : value
  );

/** The same as readDateText, for a day written as 2026/1/5 as well. */
export const readSlashedDateText = (value: string, zone?: string) => {
  const day = value.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/);
  return readDateText(
    day
      ? `${day[1]}-${day[2]!.padStart(2, '0')}-${day[3]!.padStart(2, '0')}`
      : value,
    zone
  );
};
