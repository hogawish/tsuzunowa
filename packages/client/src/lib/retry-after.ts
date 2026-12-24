/**
 * How many milliseconds a Retry-After header asks to wait, given in seconds
 * or as an HTTP date. Undefined when there is none or it cannot be read.
 */
export const readRetryAfter = (headers: Headers): number | undefined => {
  const value = headers.get('retry-after')?.trim();
  if (!value) return undefined;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  // Date.parse also takes things like "-5", which no HTTP date looks like.
  const date = /^[a-z]{3}/i.test(value) ? Date.parse(value) : NaN;
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
};
