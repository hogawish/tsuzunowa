const openableProtocols = new Set(['http:', 'https:', 'mailto:', 'tel:']);

/**
 * The address to open for a stored value, or null when it is not a complete
 * http, https, mailto or tel address. The parser drops the same spaces, line
 * breaks and control characters as a browser does, so open the address
 * returned here rather than the value itself.
 */
export const readOpenableUrl = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return openableProtocols.has(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
};

export const isValidUrl = (url: string) => readOpenableUrl(url) !== null;
