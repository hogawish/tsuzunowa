// SPDX-License-Identifier: Apache-2.0

// Notion's v1 heading attributes and v2 toggle containers both encode an
// explicit heading and its children. Only consume complete containers.
export function readNotionToggle(source) {
  const legacy =
    /^(#{1,4})[ \t]+(.*?)[ \t]+\{(?=[^}\n]*\btoggle="true")[^}\n]*\}[ \t]*(?:\n|$)/.exec(
      source
    );
  if (legacy) {
    let end = legacy[0].length;
    const body = [];
    let pending = [];
    for (const match of source.slice(end).matchAll(/[^\n]*(?:\n|$)/g)) {
      if (!match[0]) break;
      const line = match[0].replace(/\n$/, '');
      if (/^\t/.test(line)) {
        body.push(...pending, line.slice(1));
        pending = [];
        end = legacy[0].length + match.index + match[0].length;
      } else if (!line.trim()) pending.push('');
      else break;
    }
    return {
      raw: source.slice(0, end),
      title: legacy[2],
      body: body.join('\n'),
      level: legacy[1].length,
    };
  }

  const open = /^<toggle(?:\s+[^<>\n]*)?>[ \t]*\n/.exec(source);
  if (!open) return;
  const level = Number(/\bheading="h([1-4])"/.exec(open[0])?.[1]) || null;
  let depth = 1;
  let fence;
  const contents = [];
  for (const match of source
    .slice(open[0].length)
    .matchAll(/[^\n]*(?:\n|$)/g)) {
    if (!match[0]) break;
    const line = match[0].replace(/\n$/, '');
    const tag = line.trim();
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (
        delimiter &&
        delimiter[1][0] === fence[0] &&
        delimiter[1].length >= fence.length &&
        !delimiter[2].trim()
      )
        fence = undefined;
    } else if (delimiter) {
      fence = delimiter[1];
    } else if (/^<toggle(?:\s+[^<>]*)?>$/.test(tag)) {
      depth++;
    } else if (tag === '</toggle>' && --depth === 0) {
      const separator = contents.findIndex((value) => !value.trim());
      const title = (
        separator === -1 ? contents : contents.slice(0, separator)
      ).join('\n');
      return {
        raw: source.slice(0, open[0].length + match.index + match[0].length),
        title: title === '<p />' ? '' : title,
        body: separator === -1 ? '' : contents.slice(separator + 1).join('\n'),
        level,
      };
    }
    contents.push(line);
  }
}

export const notionToggleMarkdown = {
  name: 'notionToggle',
  level: 'block',
  start: (source) =>
    /^(?:<toggle(?:\s|>)|#{1,4}[ \t]+[^\n]*\{[^}\n]*\btoggle="true")/m.exec(
      source
    )?.index,
  tokenizer(source) {
    const toggle = readNotionToggle(source);
    if (toggle) return { type: 'notionToggle', ...toggle };
  },
};
