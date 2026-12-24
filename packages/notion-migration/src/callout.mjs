// SPDX-License-Identifier: Apache-2.0
// Migration-side normalization of the legacy-compatible Container contract.
// Only emoji and the editor's named palette become decoration attributes.
const emoji =
  /^(?:\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3|\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*)$/u;
export const calloutColors = [
  'gray',
  'brown',
  'orange',
  'yellow',
  'green',
  'blue',
  'purple',
  'pink',
  'red',
];

/** Same absolute-link policy as the connected reader. No resource is fetched. */
export function safeCalloutLink(value) {
  if (typeof value !== 'string' || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  if (
    url.username ||
    url.password ||
    !['http:', 'https:', 'mailto:', 'tel:'].includes(url.protocol)
  )
    return undefined;
  if (
    [...url.searchParams.keys()].some((key) =>
      /^(x-amz-|x-goog-|signature$|awsaccesskeyid$)/i.test(key)
    )
  )
    return undefined;
  return url.href;
}

export function calloutAppearance(icon, color) {
  const differences = [];
  let value = icon;
  if (value && typeof value === 'object')
    value =
      value.type === 'emoji' || value.type == null ? value.emoji : undefined;
  const safeIcon =
    typeof value === 'string' && value.length <= 32 && emoji.test(value)
      ? value
      : null;
  if (icon != null && icon !== '' && !safeIcon)
    differences.push('callout-icon');
  let background = null,
    textColor = null;
  if (
    color != null &&
    !['', 'default', 'default_background', 'default_bg'].includes(color)
  ) {
    // HTML exports call Notion's green teal.
    const match =
      typeof color === 'string' &&
      /^(gray|brown|orange|yellow|green|blue|purple|pink|red)(?:(_background|_bg))?$/.exec(
        color.replace(/^teal(?=_|$)/, 'green')
      );
    if (!match) differences.push('callout-color');
    else if (match[2]) background = match[1];
    // The current inline text/highlight palette has no brown entry.
    // Container backgrounds have their own brown presentation.
    else if (match[1] === 'brown') differences.push('callout-color');
    else textColor = match[1];
  }
  return {
    attrs: { container: true, icon: safeIcon, blockBackground: background },
    textColor,
    differences,
  };
}

function readAttributes(text) {
  const attributes = {},
    differences = [];
  const duplicate = new Set();
  const remaining = text.replace(
    /([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g,
    (_, key, double, single) => {
      key = key.toLowerCase();
      if (Object.hasOwn(attributes, key)) duplicate.add(key);
      attributes[key] = double ?? single;
      if (!['icon', 'color'].includes(key))
        differences.push('callout-attributes');
      return '';
    }
  );
  if (remaining.trim() || duplicate.size)
    differences.push('callout-attributes');
  for (const key of duplicate) delete attributes[key];
  return { attributes, differences: [...new Set(differences)] };
}

/** Notion v1 uses tab-indented children; v2 uses unindented Markdown.
 * Keep nested callouts and fenced code intact. Decoration text is never HTML. */
export const notionCalloutMarkdown = {
  name: 'notionCallout',
  level: 'block',
  start: (src) => /^<callout(?:\s|>)/im.exec(src)?.index,
  tokenizer(src) {
    const opening = /^<callout\b([^<>\r\n]*)>[ \t]*(?:\r?\n|$)/i.exec(src);
    if (!opening) return;
    const { attributes, differences } = readAttributes(opening[1]);
    const indents = [0];
    let fence,
      consumed = opening[0].length,
      end;
    for (const match of src.slice(consumed).matchAll(/[^\n]*(?:\n|$)/g)) {
      if (!match[0]) break;
      const line = match[0].replace(/\r?\n$/, '');
      const marker = /^[ \t]*(`{3,}|~{3,})/.exec(line)?.[1];
      const closeFence =
        fence &&
        new RegExp(
          '^[ \\t]*' + fence[0] + '{' + fence.length + ',}[ \\t]*$'
        ).test(line);
      if (fence) {
        if (closeFence) fence = undefined;
      } else if (marker) fence = marker;
      else {
        const indent = (/^[ \t]*/.exec(line)?.[0] ?? '').replaceAll(
          '\t',
          '    '
        ).length;
        if (/^[ \t]*<callout\b[^<>]*>[ \t]*$/i.test(line)) indents.push(indent);
        else if (
          /^[ \t]*<\/callout>[ \t]*$/i.test(line) &&
          indent === indents.at(-1)
        ) {
          indents.pop();
          if (!indents.length) {
            end = consumed;
            consumed += match[0].length;
            break;
          }
        }
      }
      consumed += match[0].length;
    }
    if (end == null) return;
    let body = src.slice(opening[0].length, end);
    const nonblank = body.split(/\r?\n/).filter((line) => line.trim());
    if (nonblank.length && nonblank.every((line) => line.startsWith('\t')))
      body = body.replace(/^\t/gm, '');
    return {
      type: 'notionCallout',
      raw: src.slice(0, consumed),
      body,
      icon: attributes.icon,
      color: attributes.color,
      differences,
    };
  },
};
