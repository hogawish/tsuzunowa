const entities: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** Text of a person, made safe both between tags and inside an attribute. */
export const escapeHtml = (value: unknown): string =>
  String(value ?? '').replace(/[&<>"']/g, (char) => entities[char]!);

type Attributes = Record<string, string | number | boolean | null | undefined>;

const voidTags = new Set(['br', 'hr', 'img', 'input', 'col', 'meta', 'link']);

/**
 * Writes one element. Attribute values are escaped here. The children are HTML
 * already, so text goes through `escapeHtml` first.
 */
export const tag = (
  name: string,
  attributes: Attributes = {},
  ...children: string[]
): string => {
  const written = Object.entries(attributes)
    .filter(([, value]) => value !== null && value !== undefined)
    .filter(([, value]) => value !== false && value !== '')
    .map(([key, value]) =>
      value === true ? ` ${key}` : ` ${key}="${escapeHtml(value)}"`
    )
    .join('');
  return voidTags.has(name)
    ? `<${name}${written}>`
    : `<${name}${written}>${children.join('')}</${name}>`;
};

export const classes = (
  ...names: (string | false | null | undefined)[]
): string => names.filter(Boolean).join(' ');

/** The colors a person can pick, which are also the names of the classes. */
const colors = new Set([
  'gray',
  'brown',
  'orange',
  'yellow',
  'green',
  'blue',
  'purple',
  'pink',
  'red',
]);

export const colorClass = (prefix: string, value: unknown): string | null =>
  typeof value === 'string' && colors.has(value) ? `${prefix}-${value}` : null;

/** An address of a file in the export, relative to the page that names it. */
export const siteHref = (path: string, fromPath: string): string =>
  '../'.repeat(fromPath.split('/').length - 1) +
  path.split('/').map(encodeURIComponent).join('/');
