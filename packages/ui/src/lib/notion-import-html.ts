import type { JSONContent } from '@tiptap/core';
import { Marked } from 'marked';

import {
  type FileSubtype,
  getBlockIndent,
  getToggleHeadingLevel,
  resolveColumnWidths,
} from '@colanode/core';

import {
  readImageLayout,
  readImportedImageLayout,
  readTextAlign,
} from './image-layout';
import { attachmentMime, attachmentSubtype } from './notion-attachments';
import { readRollup, type RollupNames } from './notion-import-rollups';
import {
  calloutAppearance,
  calloutColors,
  notionCalloutMarkdown,
  safeCalloutLink,
  type NotionCalloutToken,
} from '../../../notion-migration/src/callout.mjs';
import {
  notionToggleMarkdown,
  type NotionToggleToken,
} from '../../../notion-migration/src/toggle-markdown.mjs';

// Editor Markdown extensions must not change the migration file parser.
const notionMarkdown: Marked = new Marked({
  extensions: [
    {
      ...notionCalloutMarkdown,
      renderer(token): string {
        const value = token as NotionCalloutToken;
        const appearance = calloutAppearance(value.icon, value.color);
        const issues = [
          ...new Set([...value.differences, ...appearance.differences]),
        ];
        const { icon, blockBackground } = appearance.attrs;
        return (
          '<blockquote data-type="container"' +
          (icon ? ' data-icon="' + icon + '"' : '') +
          (blockBackground
            ? ' data-block-background="' + blockBackground + '"'
            : '') +
          (appearance.textColor
            ? ' data-notion-callout-color="' + appearance.textColor + '"'
            : '') +
          (issues.length
            ? ' data-notion-callout-differences="' + issues.join(' ') + '"'
            : '') +
          '>' +
          notionMarkdown.parse(value.body, { async: false }) +
          '</blockquote>\n'
        );
      },
    },
    {
      ...notionToggleMarkdown,
      renderer(token): string {
        const { level, title, body } = token as NotionToggleToken;
        const heading = level ? 'h' + level : null;
        const summary = notionMarkdown.parseInline(title, { async: false });
        return (
          '<details><summary>' +
          (heading
            ? '<' + heading + '>' + summary + '</' + heading + '>'
            : summary) +
          '</summary>' +
          notionMarkdown.parse(body, { async: false }) +
          '</details>\n'
        );
      },
    },
  ],
});
export const cleanName = (path: string) =>
  path
    .split('/')
    .at(-1)!
    .replace(/\.(html?|md|csv)$/i, '')
    .replace(/ [a-f\d]{32}$/i, '') || 'Untitled';
export const stem = (path: string) => path.replace(/\.(html?|md|csv)$/i, '');
export const dir = (path: string) => path.slice(0, path.lastIndexOf('/') + 1);

export function notionId(value: string) {
  return value
    .match(
      /(?:^|[- \x2F])([0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i
    )?.[1]
    ?.replaceAll('-', '')
    .toLowerCase();
}

/**
 * The Notion ids folded into an exported name, outermost first, without the
 * trailing one notionId returns.
 *
 * Notion writes a sub page beside the page that owns it. When the resulting
 * path would be too long it stops nesting and folds the owners into the
 * file's own name instead, as "Owner <id>_Child <id>.csv". An owner named
 * that way has no file of its own, so anything reading only the trailing id
 * cannot see that it exists - and a walk up the parents stops dead at it,
 * taking every descendant with it.
 */
export function notionFoldedIds(value: string) {
  const name = value.split('/').at(-1)!.replace(/_all$/i, '');
  if (!notionId(name)) return [];
  const ids = [
    ...name.matchAll(
      /(?:^|[-\s_])([0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?=_|$)/gi
    ),
  ].map((match) => match[1]!.replaceAll('-', '').toLowerCase());
  return ids.slice(0, -1);
}

// Archive paths never become filesystem paths. Reject aliases before unzip so
// traversal, duplicate names and oversized entries cannot bypass the preview.
export const archivePath = (path: string) => {
  if (
    /^[/\\]|^[a-z]:|\\/i.test(path) ||
    Array.from(path).some((c) => c.charCodeAt(0) < 32)
  )
    throw new Error('Unsafe ZIP path.');
  const parts = path.normalize('NFC').split('/');
  if (parts.some((part) => part === '..' || part === '.'))
    throw new Error('Unsafe ZIP path.');
  return parts.join('/');
};
export const localPath = (base: string, href: string): string | null => {
  if (/^[a-z][a-z\d+.-]*:|^\/\//i.test(href)) return null;
  // Notion leaves a # in a page's name as it is. One that is still followed
  // by a file name belongs to the path, unless it comes after a document.
  href = href.replace(
    /(?<!\.(?:html?|md|csv))#(?=.*\.[a-z\d]{2,5}(?:[?#]|$))/gi,
    '%23'
  );
  if (href.startsWith('#')) return null;
  try {
    const value = decodeURIComponent(href.split(/[?#]/)[0]!).replaceAll(
      '\\',
      '/'
    );
    if (
      value.startsWith('/') ||
      Array.from(value).some((c) => c.charCodeAt(0) < 32)
    )
      return null;
    const parts = dir(base).split('/').filter(Boolean);
    for (const part of value.split('/')) {
      if (part === '..') {
        if (!parts.length) return null;
        parts.pop();
      } else if (part && part !== '.') parts.push(part);
    }
    return parts.join('/').normalize('NFC');
  } catch {
    return null;
  }
};
const blockId = '[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const plainId = (id: string) => id.replaceAll('-', '').toLowerCase();

/** The block a link points at, which Notion names after the last #. */
export const linkedBlockId = (href: string) => {
  const id = new RegExp(`#(${blockId})$`, 'i').exec(href)?.[1];
  return id ? plainId(id) : undefined;
};

/** The address in Notion of a page that a link names but the export lacks. */
const missingPageLink = (link: Element) => {
  const href = link.getAttribute('href') ?? '';
  // Only the name matters here, and the folder can be above the export.
  const target = localPath('', href.replace(/^(?:\.\.?\/)+/, ''));
  // A link to a database can leave out the ending of its file.
  if (!target || !/(?:\.(?:html?|md|csv)|[a-f\d]{32})$/i.test(target))
    return null;
  const id =
    notionId(stem(target).replace(/_all$/i, '')) ??
    notionId(link.getAttribute('data-notion-page-id') ?? '');
  const block = linkedBlockId(href);
  return id && `https://www.notion.so/${id}${block ? `#${block}` : ''}`;
};

/** The links to blocks in a page's source, as a cheap look ahead. */
export const readBlockLinks = (text: string) =>
  Array.from(
    text.matchAll(
      new RegExp(
        `(?<!table_of_contents-link" )(?:href="|\\]\\()([^"()\\s]*#(?:${blockId}))[")]`,
        'gi'
      )
    ),
    (match) => match[1]!.replaceAll('&amp;', '&')
  );

/** The blocks that links point at, among those a page was read into. */
export const findLinkedBlocks = (blocks: JSONContent[]): string[] =>
  blocks.flatMap((block) => [
    ...(block.attrs?.importBlockId ? [String(block.attrs.importBlockId)] : []),
    ...findLinkedBlocks(block.content ?? []),
  ]);

/** The name a file is shown by. Some exports leave its address encoding on. */
const fileName = (name: string) => {
  let decoded = name;
  // Only encoded characters outside ASCII are proof; "50%25.png" is a name.
  if (/%[c-f][\da-f]%[89ab][\da-f]/i.test(name))
    try {
      decoded = decodeURIComponent(name);
    } catch {
      // A name cut in the middle of a character stays as it is.
    }
  return decoded.replace(/[/\\]/g, '_').normalize('NFC');
};
const safeLink = (value: string) =>
  /^(https?:|mailto:|tel:)/i.test(value) ? value : null;

/**
 * Notion marks its own chrome with an `icon` class: the glyph that states a
 * property's type, the avatar beside a person's name, the favicon of a page
 * link or a bookmark. These are drawn from the thing they decorate, carry no
 * content of their own, and their `src` is usually a Notion URL that the
 * export never contains. The class sits on the image for a person's avatar
 * and on the span around it for a property's glyph. The recognized contexts
 * below distinguish decorations from content images that also have a class.
 */
const decoration =
  '.property-icon img,.user img.icon,a[href] > img.icon,.bookmark img.icon';
export const isNotionDecoration = (node: Element) => {
  const figure = node.closest('figure');
  // A dedicated content image is retained even if it happens to carry an
  // icon class. Only recognized surrounding export chrome is discarded.
  if (figure && !figure.matches('.bookmark') && !node.closest('table'))
    return false;
  return node.matches(decoration);
};
const media = 'img,video,audio,object,embed,iframe';
const mediaSources = 'img,video,audio,source,object,embed,iframe';
/** Media that stands for itself, with Notion's own chrome left out. */
const contentMedia = (node: Element | DocumentFragment, selector = media) =>
  Array.from(node.querySelectorAll(selector)).filter(
    (child) => !isNotionDecoration(child)
  );

export class NotionNestingError extends Error {
  constructor(
    readonly path: string,
    readonly depth: number | null,
    options?: ErrorOptions
  ) {
    super(
      depth === null
        ? 'Document nesting exceeded the parser stack: ' + path
        : 'Document nesting exceeds ' + maxNestingDepth + ' levels: ' + path,
      options
    );
  }
}

export function notionNestingError(error: unknown, path: string) {
  if (error instanceof NotionNestingError) return error;
  if (
    error instanceof RangeError &&
    /maximum call stack|too much recursion/i.test(error.message)
  )
    return new NotionNestingError(path, null, { cause: error });
  return null;
}

/**
 * A page's source as nodes, for a caller that both scans and parses it.
 * Parsing takes the nodes apart, so scan first.
 */
export function notionTemplate(document: Document, path: string, text: string) {
  const template = document.createElement('template');
  try {
    template.innerHTML = /\.md$/i.test(path)
      ? notionMarkdown.parse(text, { async: false })
      : text;
  } catch (error) {
    throw notionNestingError(error, path) ?? error;
  }
  return template;
}

export function scanNotionAttachments(
  document: Document,
  path: string,
  source: string | HTMLTemplateElement
) {
  const template =
    typeof source === 'string'
      ? notionTemplate(document, path, source)
      : source;
  return contentMedia(
    template.content,
    mediaSources + ',a[download],figure.file a[href],.source > a[href]'
  ).flatMap((node) => {
    const target = localPath(
      path,
      node.getAttribute('src') ??
        node.getAttribute('data') ??
        node.getAttribute('href') ??
        ''
    );
    // An uploaded or embedded HTML, Markdown or CSV file is a file. Only a
    // name with a Notion ID can be a page of the export.
    if (
      target &&
      node.matches('iframe,.source > a') &&
      /\.(?:html?|md|csv)$/i.test(target) &&
      notionId(stem(target).replace(/_all$/i, ''))
    )
      return [];
    return target ? [target] : [];
  });
}

export type NotionRowProperty = {
  type: string;
  text: string;
  tags: { name: string; color?: string }[];
  date?: string;
  dateEnd?: string;
  checked?: boolean;
  /** The rows a relation names. */
  relations?: { target: string; link?: Element }[];
};

/** The rows a relation cell names, each with its link when it has one. */
function readRelations(cell: Element) {
  const rest = cell.cloneNode(true) as Element;
  rest.querySelectorAll('a[href],.icon').forEach((node) => node.remove());
  const unlinked = rest.textContent?.replace(/^[\s,]+|[\s,]+$/g, '');
  return [
    ...Array.from(cell.querySelectorAll('a[href]'), (link) => {
      const name = link.cloneNode(true) as Element;
      name.querySelectorAll('.icon').forEach((icon) => icon.remove());
      return {
        target: name.textContent?.trim() ?? '',
        // A link still in its page would keep the whole page in memory.
        link: link.cloneNode(true) as Element,
      };
    }),
    ...(unlinked ? [{ target: unlinked }] : []),
  ];
}

function readRowProperties(fragment: DocumentFragment) {
  const properties = new Map<string, NotionRowProperty | null>();
  const ambiguousPropertyTypes = new Map<string, Set<string>>();
  const rows = fragment.querySelectorAll<HTMLTableRowElement>(
    'tr[class*="property-row-"]'
  );
  for (const row of Array.from(rows)) {
    const heading = row.cells[0];
    const cell = row.cells[1];
    const name = heading?.textContent?.trim().normalize('NFC');
    const type = Array.from(row.classList)
      .find((name) => name.startsWith('property-row-'))
      ?.slice('property-row-'.length);
    if (!name || heading?.tagName !== 'TH' || !cell || !type) continue;
    const previous = properties.get(name);
    if (previous !== undefined) {
      const types = ambiguousPropertyTypes.get(name) ?? new Set<string>();
      if (previous) types.add(previous.type);
      types.add(type);
      ambiguousPropertyTypes.set(name, types);
      properties.set(name, null);
      continue;
    }
    const tags = Array.from(cell.querySelectorAll('.selected-value')).flatMap(
      (tag) => {
        const name = tag.textContent?.trim();
        const color = Array.from(tag.classList)
          .find((name) => name.startsWith('select-value-color-'))
          ?.slice('select-value-color-'.length);
        return name ? [{ name, color }] : [];
      }
    );
    const on = Boolean(cell.querySelector('.checkbox-on'));
    const off = Boolean(cell.querySelector('.checkbox-off'));
    properties.set(name, {
      type,
      tags,
      text: cell.textContent?.trim() ?? '',
      date:
        cell.querySelector('time[datetime]')?.getAttribute('datetime') ??
        undefined,
      dateEnd:
        cell.querySelectorAll('time[datetime]')[1]?.getAttribute('datetime') ??
        undefined,
      checked: on === off ? undefined : on,
      ...(type === 'relation' && { relations: readRelations(cell) }),
    });
  }
  return { properties, ambiguousPropertyTypes };
}

export const rowValuesWarning = (pages: number) =>
  `Kept the property values of ${pages} database ${pages === 1 ? 'row' : 'rows'} as a table at the top of the page, because the owning database could not be confirmed.`;

export const relationsWithheldWarning =
  'Some rows name related rows that are not in this import, or show rollups that could not be checked for such names. These were left out and are listed in the report.';

/** A related row that a page's values name and this import does not hold. */
export type WithheldRowRelation = {
  /** The property, as the export headed it. */
  name: string;
  /** The cell as the export wrote it. */
  value: string;
  /** The row it names, as the export wrote that name. */
  target: string;
  reason: 'not-found' | 'not-checked';
};

/** One entry for each property that lost names, without the names. */
export const relationDifferences = (
  withheld: readonly { path: string; name: string }[]
) => {
  const seen = new Map<string, { path: string; name: string; count: number }>();
  for (const { path, name } of withheld) {
    const key = path + '\0' + name;
    const entry = seen.get(key) ?? { path, name, count: 0 };
    entry.count++;
    seen.set(key, entry);
  }
  return Array.from(seen.values(), ({ path, name, count }) => ({
    code: 'relation-withheld',
    source: { path },
    setting: name,
    count,
    message:
      'Names of related rows that are not in this import, or rollups that could not be checked for them, were left out. relationsWithheld lists them.',
  }));
};

/**
 * The values of a row belong in the fields of its database. A row that stays
 * an ordinary page has no fields, so its values are written above its text
 * instead of being lost. Returns nothing when no property holds a value.
 *
 * A related row stays as a link when this import holds it. The name of any
 * other is told to `onRelationWithheld` and is not written: whoever reads
 * this page may have no sight of what it names.
 */
export function rowValuesTable(
  document: Document,
  source: Element | null,
  {
    properties,
    hasPage,
    onRelationWithheld,
    rollupNames,
  }: {
    properties?: ReadonlyMap<string, NotionRowProperty | null>;
    hasPage: (href: string) => boolean;
    onRelationWithheld: (withheld: WithheldRowRelation) => void;
    rollupNames: RollupNames;
  }
) {
  const related =
    !!source?.querySelector('.property-row-relation > td:not(:empty)') ||
    [...(properties?.values() ?? [])].some(
      (property) => property?.relations?.length
    );
  const rollupText = (name: string, value: string) => {
    const { text, withheld } = readRollup(value, rollupNames, related);
    for (const entry of withheld) onRelationWithheld({ name, value, ...entry });
    return text;
  };
  const relationLinks = (
    name: string,
    value: string,
    relations: { target: string; link?: Element }[],
    own: boolean
  ) => {
    const links = document.createDocumentFragment();
    for (const { target, link } of relations) {
      const href = link?.getAttribute('href') ?? '';
      const address = link && missingPageLink(link);
      // A path is only good from the page it was written on.
      const found = [own || /^https?:/i.test(href) ? href : '', address].find(
        (href) => href && hasPage(href)
      );
      if (!link || !found) {
        onRelationWithheld({ name, value, target, reason: 'not-found' });
        continue;
      }
      const kept = link.cloneNode(true) as Element;
      kept.setAttribute('href', found);
      links.append(...(links.childNodes.length ? [', '] : []), kept);
    }
    return links;
  };
  const table = document.createElement('table');
  const seen = new Set<string>();
  const add = (name: string, value: Node) => {
    const row = document.createElement('tr');
    const heading = document.createElement('th');
    heading.textContent = name;
    const cell = document.createElement('td');
    cell.append(value);
    row.append(heading, cell);
    table.append(row);
  };
  for (const row of Array.from(source?.querySelectorAll('tr') ?? [])) {
    // A property can have a value and no name.
    const name = row.cells[0]?.textContent?.trim() ?? '';
    const cell = row.cells[1]?.cloneNode(true) as Element | undefined;
    if (!cell) continue;
    seen.add(name.normalize('NFC'));
    if (row.matches('.property-row-relation'))
      cell.replaceChildren(
        relationLinks(
          name,
          cell.textContent?.trim() ?? '',
          readRelations(cell),
          true
        )
      );
    if (row.matches('.property-row-rollup')) {
      const value = cell.textContent?.trim() ?? '';
      const text = rollupText(name, value);
      if (text !== value) cell.textContent = text;
    }
    cell.querySelectorAll('.status-dot').forEach((icon) => icon.remove());
    cell
      .querySelectorAll('.checkbox-on,.checkbox-off')
      .forEach((box) =>
        box.replaceWith(box.matches('.checkbox-on') ? '☑' : '☐')
      );
    const files = row.matches('.property-row-file');
    // The export separates several labels by style only.
    cell.querySelectorAll('.selected-value').forEach(separateFromPrevious);
    if (!cell.textContent?.trim() && !cell.querySelector('img,a[href]'))
      continue;
    const value = document.createDocumentFragment();
    for (const nodes of files
      ? Array.from(cell.childNodes, (node) => [node])
      : [Array.from(cell.childNodes)]) {
      // One paragraph for each value. The span keeps a lone page link a link.
      const paragraph = document.createElement('p');
      const span = document.createElement('span');
      span.append(...nodes);
      paragraph.append(span);
      value.append(paragraph);
    }
    add(name, value);
  }
  // Another export of the same row may list properties this one left out.
  for (const [name, property] of properties ?? []) {
    if (seen.has(name) || !property?.text) continue;
    if (property.type !== 'relation') {
      const text =
        property.type === 'rollup'
          ? rollupText(name, property.text)
          : property.text;
      if (text) add(name, document.createTextNode(text));
      continue;
    }
    const links = relationLinks(
      name,
      property.text,
      property.relations ?? [{ target: property.text }],
      false
    );
    if (!links.childNodes.length) continue;
    // The span keeps a lone page link a link.
    const paragraph = document.createElement('p');
    const span = document.createElement('span');
    span.append(links);
    paragraph.append(span);
    add(name, paragraph);
  }
  return table.rows.length ? table : null;
}

/** An emoji by its code points, or an image by its path in the archive. */
export type NotionPageIcon = { emoji: string } | { image: string };

export const missingIconsWarning =
  'Some page icons were left out: they are not in the ZIP, or are not JPEG, PNG or WebP images of up to 10 MB.';

/** The type a page icon is uploaded as, when the app accepts it. */
export const iconMimeType = (path: string, size: number) =>
  size > 0 && size <= 10 * 1024 * 1024
    ? {
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        png: 'image/png',
        webp: 'image/webp',
      }[path.split('.').at(-1)!.toLowerCase()]
    : undefined;

function readPageIcon(root: ParentNode, path: string) {
  const icon = root.querySelector('.page-header-icon .icon');
  if (!icon) return;
  if (icon.tagName === 'IMG')
    return { image: localPath(path, icon.getAttribute('src') ?? '') ?? '' };
  const emoji = icon.getAttribute('data-emoji') || icon.textContent?.trim();
  if (!emoji) return;
  return {
    emoji: Array.from(emoji, (character) =>
      character.codePointAt(0)!.toString(16).padStart(4, '0')
    ).join('-'),
  };
}

/**
 * Leaves people as their names, the way a CSV writes them. Notion draws the
 * first letter of a name for a person without a picture, and separates the
 * people of one value by style only. Everything that reads the page takes
 * its text from here, so neither the values nor what is compared with the
 * CSV has to know about it.
 */
function readPeopleAsNames(content: DocumentFragment) {
  content
    .querySelectorAll('.user span.user-icon')
    .forEach((icon) => icon.remove());
  content.querySelectorAll('td > .user').forEach(separateFromPrevious);
}

/** Text between two values already separates them. */
function separateFromPrevious(value: Element) {
  if (value.previousSibling && value.previousSibling.nodeType === 1)
    value.before(', ');
}

export function parseNotionDocument(
  document: Document,
  path: string,
  source: string | HTMLTemplateElement
) {
  // Inert template: never insert untrusted HTML into a live document, and
  // never fetch remote images/resources while inspecting an import.
  const template =
    typeof source === 'string'
      ? notionTemplate(document, path, source)
      : source;
  const tableOfContents = !!template.content.querySelector(
    'nav.table_of_contents'
  );
  template.content
    .querySelectorAll('script,style,link,meta,nav')
    .forEach((node) => node.remove());
  readPeopleAsNames(template.content);
  const title =
    template.content
      .querySelector('h1.page-title,header h1,title')
      ?.textContent?.trim() || cleanName(path);
  // A CSV writes a title that is one link as its address, not its text.
  const heading = template.content.querySelector('h1.page-title');
  const link = heading?.querySelector('a[href]');
  const titleLink =
    link && link.textContent?.trim() === heading?.textContent?.trim()
      ? link.getAttribute('href')!
      : undefined;
  // Notion writes a properties table only for a page that is a row of a
  // database. A page outside a database cannot carry properties, so this
  // marks the page as a row even when the archive loses the owning table.
  const propertyTable = template.content.querySelector('table.properties');
  const row = !!propertyTable;
  const icon: NotionPageIcon | undefined = readPageIcon(template.content, path);
  const { properties, ambiguousPropertyTypes } = readRowProperties(
    template.content
  );
  const body =
    template.content.querySelector('.page-body,main,article') ??
    template.content;
  if (
    /\.md$/i.test(path) &&
    body.querySelector('h1')?.textContent?.trim() === cleanName(path)
  )
    body.querySelector('h1')?.remove();
  body
    .querySelectorAll('header,.page-title,head,title')
    .forEach((node) => node.remove());
  body
    .querySelectorAll(
      '[data-notion-import-database], [data-notion-import-database-view]'
    )
    .forEach((node) => {
      node.removeAttribute('data-notion-import-database');
      node.removeAttribute('data-notion-import-database-view');
    });
  if (
    body.firstElementChild?.tagName === 'H1' &&
    body.firstElementChild.textContent?.trim() === title
  )
    body.firstElementChild.remove();
  const fragment = document.createDocumentFragment();
  fragment.append(...Array.from(body.childNodes));
  return {
    title,
    titleLink,
    icon,
    fragment,
    row,
    propertyTable,
    properties,
    ambiguousPropertyTypes,
    tableOfContents,
  };
}

export const tableOfContentsWarning =
  'A table of contents was left out; the headings it listed were kept.';

type NotionPageReference = {
  path: string;
  name?: string;
  kind: 'page' | 'database' | 'record';
  parent?: string;
  row?: boolean;
};

// A child's block ID equals the actual page ID. Ordinary links to pages
// have their own block ID, including when they use the same figure class.
export function readNotionChildPaths(body: DocumentFragment, path: string) {
  const children = new Set<string>();
  for (const figure of Array.from(
    body.querySelectorAll('figure.link-to-page[id]')
  )) {
    const links = figure.querySelectorAll(':scope > a[href]');
    if (links.length !== 1) continue;
    const href = links[0]!.getAttribute('href')!;
    if (/[?#]/.test(href)) continue;
    const target = localPath(path, href);
    if (
      target &&
      /\.(?:html?|md|csv)$/i.test(target) &&
      notionId(stem(target)) === figure.id.replaceAll('-', '').toLowerCase()
    ) {
      children.add(target);
    }
  }
  return [...children];
}

export const unresolvedNotionParentPage = {
  path: '#unresolved-parents',
  name: 'Notion — Parent unresolved',
};

export function unresolvedNotionParents(
  items: Iterable<NotionPageReference>,
  uncertain: ReadonlySet<string>,
  confirmedRoots: ReadonlySet<string> = new Set()
) {
  const entries = Array.from(items);
  if (entries.length === 0) return [];
  const firstDirectory = dir(entries[0]!.path);
  let exportRoot = firstDirectory;
  let flat = true;
  const roots: NotionPageReference[] = [];
  for (const item of entries) {
    const directory = dir(item.path);
    if (directory !== firstDirectory) flat = false;
    while (!directory.startsWith(exportRoot))
      exportRoot = dir(exportRoot.slice(0, -1));
    if (!item.parent && item.kind !== 'record') roots.push(item);
  }
  return roots
    .filter(
      ({ path }) =>
        !confirmedRoots.has(path) &&
        (uncertain.has(path) ||
          dir(path) !== exportRoot ||
          (flat && roots.length > 1))
    )
    .map(({ path }) => path)
    .sort();
}

export function restoreNotionChildParents(
  childPaths: ReadonlyMap<string, readonly string[]>,
  byPath: ReadonlyMap<string, NotionPageReference>,
  warnings: Set<string>
) {
  const parents = new Map<string, string | null>();
  const uncertain = new Set<string>();
  for (const [source, targets] of childPaths) {
    if (byPath.get(source)?.kind !== 'page') continue;
    for (const path of targets) {
      const child = byPath.get(path);
      if (
        !child ||
        child.path === source ||
        child.parent ||
        child.kind === 'record' ||
        // A row belongs to its database, never to whoever links to it.
        child.row
      )
        continue;
      // A link-to-page block is also how Notion exports a plain reference
      // to a page elsewhere in the workspace. An exported sub-page is
      // written beside the page that owns it or below that folder, so a
      // target in another branch of the archive is a reference, not a
      // child. A flat export keeps every page in one folder and still
      // relies on these links, so an equal folder stays eligible.
      if (!dir(child.path).startsWith(dir(source))) continue;
      const previous = parents.get(child.path);
      if (previous === undefined || previous === source) {
        parents.set(child.path, source);
      } else {
        parents.set(child.path, null);
        uncertain.add(child.path);
        warnings.add('A Notion page had conflicting parent links.');
      }
    }
  }

  const checked = new Set<string>();
  const parentOf = (path: string) =>
    byPath.get(path)?.parent ?? parents.get(path);
  for (const child of parents.keys()) {
    const path = new Set<string>();
    let current: string | null | undefined = child;
    while (current && !checked.has(current) && !path.has(current)) {
      path.add(current);
      current = parentOf(current);
    }
    if (current && path.has(current)) {
      // Drop inferred edges in the cycle. The archive's existing hierarchy
      // and any incoming chain leading to it can still be imported.
      let cycleNode = current;
      do {
        const next = parentOf(cycleNode)!;
        parents.delete(cycleNode);
        uncertain.add(cycleNode);
        cycleNode = next;
      } while (cycleNode !== current);
      warnings.add('Circular Notion parent links were left as references.');
    }
    for (const item of path) checked.add(item);
  }
  for (const [child, parent] of parents) {
    if (parent) byPath.get(child)!.parent = parent;
  }

  return uncertain;
}

/** Notion's names for code languages the editor knows by another name. */
const codeLanguages: Record<string, string | undefined> = {
  js: 'javascript',
  jsx: 'javascript',
  ts: 'typescript',
  tsx: 'typescript',
  html: 'xml',
  toml: 'ini',
  plain: undefined,
  plaintext: undefined,
  text: undefined,
};

const codeLanguage = (elements: (Element | null)[]) => {
  const names = elements
    .flatMap((element) => [
      element?.getAttribute('data-language'),
      ...Array.from(element?.classList ?? []).map(
        (name) => /^language-(.+)$/i.exec(name)?.[1]
      ),
    ])
    .flatMap((name) => (name ? [name.toLowerCase()] : []));
  if (names.includes('mermaid')) return 'mermaid';
  const name = names[0];
  return name && Object.hasOwn(codeLanguages, name)
    ? codeLanguages[name]
    : name;
};

const equationWarning =
  'Equations are not drawn in the editor; their LaTeX source was kept as code.';

/** The LaTeX of an equation, which its drawn characters do not give back. */
const equationSource = (node: Element) =>
  (
    node.getAttribute('data-notion-equation') ??
    node.getAttribute('data-notion-inline-equation') ??
    node.querySelector('annotation[encoding="application/x-tex"]')?.textContent
  )?.trim();

/** The checkbox a to-do starts with, which Markdown may put in a paragraph. */
const leadingCheckbox = (item: Element): Element | null => {
  const first = Array.from(item.childNodes).find(
    (node) => node.nodeType === 1 || node.textContent?.trim()
  );
  if (first?.nodeType !== 1) return null;
  const element = first as Element;
  if (element.tagName === 'P') return leadingCheckbox(element);
  return element.matches('input[type="checkbox"],.checkbox-on,.checkbox-off')
    ? element
    : null;
};

/** The editor requires an item of a list to start with a line of text. */
const withFirstLine = (content: JSONContent[]): JSONContent[] =>
  content[0]?.type === 'paragraph'
    ? content
    : [{ type: 'paragraph' }, ...content];

const orderedList = (
  start: number,
  type: string | undefined,
  content: JSONContent[],
  preserveStart = false
): JSONContent => ({
  type: 'orderedList',
  ...((start !== 1 || type || preserveStart) && {
    attrs: {
      ...(start !== 1 && { start }),
      ...(type && { type }),
      ...(preserveStart && { preserveStart: true }),
    },
  }),
  content,
});

/** To-dos are a list of their own kind, so a list that mixes both is split. */
const readList = (node: Element, blocks: JSONContent[]): JSONContent[] => {
  const lists: JSONContent[] = [];
  const type = /^[aAiI]$/.exec(node.getAttribute('type') ?? '')?.[0];
  const start = Number(node.getAttribute('start') ?? 1);
  let number = Number.isInteger(start) ? start : 1;
  for (const block of blocks) {
    const item = /^(list|task)Item$/.test(block.type ?? '')
      ? block
      : { type: 'listItem', content: withFirstLine([block]) };
    const kind =
      item.type === 'taskItem'
        ? 'taskList'
        : node.tagName === 'OL'
          ? 'orderedList'
          : 'bulletList';
    const last = lists.at(-1);
    if (last?.type === kind) last.content!.push(item);
    else
      lists.push(
        kind === 'orderedList'
          ? orderedList(
              number,
              type,
              [item],
              number === 1 && node.hasAttribute('start')
            )
          : { type: kind, content: [item] }
      );
    number++;
  }
  return lists;
};

/**
 * Notion exports every item as a list of its own and numbers it with `start`.
 * Put to-dos, and numbers that carry on, back into one list.
 */
const joinLists = (blocks: JSONContent[]): JSONContent[] => {
  const joined: JSONContent[] = [];
  for (const block of blocks) {
    const last = joined.at(-1);
    const follows =
      last?.type === block.type &&
      getBlockIndent(last?.attrs) === getBlockIndent(block.attrs) &&
      (block.type === 'taskList' ||
        (block.type === 'orderedList' &&
          last?.attrs?.type === block.attrs?.type &&
          (block.attrs?.start ?? 1) ===
            (last?.attrs?.start ?? 1) + last!.content!.length));
    if (follows)
      joined[joined.length - 1] = {
        ...last,
        content: [...last!.content!, ...block.content!],
      };
    else joined.push(block);
  }
  return joined;
};

/**
 * Notion writes the blocks nested under a paragraph into a `div.indented`
 * opened inside that paragraph. A paragraph cannot hold a div, so the parser
 * ends the paragraph first and the wrapper arrives as its next sibling.
 *
 * Toggles, to-dos and list items use the same wrapper for their children. Those
 * follow a summary or the item's text and are nested by their own block.
 */
const isNestedUnderParagraph = (node: Element) =>
  node.matches('div.indented') && node.previousElementSibling?.tagName === 'P';

/** The parser turns the closing tag left over from that into an empty one. */
const isLeftoverParagraph = (node: Element) =>
  node.tagName === 'P' &&
  !node.attributes.length &&
  !node.childNodes.length &&
  !!node.previousElementSibling &&
  isNestedUnderParagraph(node.previousElementSibling);

/**
 * How deep the import follows HTML. This bounds the recursion, not the content:
 * a document deeper than this is refused by name rather than flattened, because
 * its nesting is part of what was written and cannot be put back afterwards.
 *
 * The number is measured, not chosen. A nested list counts two levels for each
 * one the writer sees, and at 500 of those pairs — this bound — a document still
 * reads in full. At 1000 the HTML parser overflows its own stack while building
 * the tree, before any of this runs, so raising the bound past here would only
 * change which error a document gets.
 */
export const maxNestingDepth = 1000;

type Marks = NonNullable<JSONContent['marks']>;

/** HTML exports call Notion's green teal. */
const notionColor = (name: string) => {
  const color = name === 'teal' ? 'green' : name;
  return calloutColors.includes(color) ? color : null;
};

const blockColor = (node: Element, pattern: RegExp) => {
  // A Callout reads its own color.
  if (node.matches('.callout')) return null;
  for (const name of Array.from(node.classList)) {
    const color = pattern.exec(name)?.[1];
    if (color) return notionColor(color);
  }
  return null;
};

/** Exports draw an underline with a border, and have no element for it. */
const isUnderlined = (node: Element) =>
  node.matches('u,ins') ||
  (node.tagName === 'SPAN' &&
    /(?:^|;)\s*(?:border-bottom\s*:[^;]*\bsolid|text-decoration(?:-line)?\s*:[^;]*\bunderline)\b/i.test(
      node.getAttribute('style') ?? ''
    ));

/** What a line of text cannot hold; a mark around these is read as blocks. */
const blockElements =
  'p,div,ul,ol,table,figure,pre,blockquote,details,aside,h1,h2,h3,h4,h5,h6,hr';

const withBackground = (block: JSONContent, color: string): JSONContent => {
  switch (block.type) {
    case 'bulletList':
    case 'orderedList':
    case 'taskList':
      // The editor joins adjacent lists, so the color belongs to the items.
      return {
        ...block,
        content: block.content?.map((item) => ({
          ...item,
          attrs: { blockBackground: color, ...item.attrs },
        })),
      };
    case 'tableRow':
      // The editor colors cells. One with a color of its own keeps it.
      return {
        ...block,
        content: block.content?.map((cell) => withBackground(cell, color)),
      };
    case 'tableCell':
    case 'tableHeader':
      return { ...block, attrs: { backgroundColor: color, ...block.attrs } };
    case 'paragraph':
    case 'heading1':
    case 'heading2':
    case 'heading3':
    case 'toggle':
    case 'blockquote':
    case 'codeBlock':
    case 'horizontalRule':
      return { ...block, attrs: { blockBackground: color, ...block.attrs } };
    default:
      return block;
  }
};
/** A bookmark card: older exports write it as a div around two links. */
const bookmarkCard = 'a.bookmark,div.bookmark.source';

/** The width of its column, which Notion writes on every cell. */
const cellWidth = (cell: Element) => {
  const width = /(?:^|;)\s*width\s*:\s*([\d.]+)px/i.exec(
    cell.getAttribute('style') ?? ''
  )?.[1];
  const pixels = Math.round(Number(width));
  return pixels > 0 && cell.getAttribute('colspan') === null ? pixels : null;
};

/** Elements without a block of their own, whose content is read instead. */
const wrappers =
  'div,figure,figcaption,section,article,main,header,footer,nav,address,center,' +
  'summary,thead,tbody,tfoot,colgroup,col,caption,dl,dt,dd,label,font,mark,' +
  'span,a,strong,b,em,i,u,ins,s,del,code,time,small,sub,sup,kbd,abbr,cite,q,callout';

/** Whether blocks show nothing: no text, and nothing that stands for itself. */
const isBlank = (blocks: JSONContent[]): boolean =>
  blocks.every(
    (block) =>
      block.type === 'hardBreak' ||
      (block.type === 'text' && !block.text?.trim()) ||
      (block.type === 'paragraph' && isBlank(block.content ?? []))
  );

/** Notion's exports write a Callout as an aside, older ones as a figure. */
// Notion writes percentages, rounded so that equal columns can differ a little.
const EQUAL_WIDTHS_TOLERANCE = 0.01;

/** The widths an export gives its columns, or null for equal ones. */
const readColumnWidths = (columns: Element[]) => {
  const written = columns.map(
    (column) => (column as HTMLElement).style?.width ?? ''
  );
  if (new Set(written).size === 1) return null;
  const sizes = written.map((width) => width.match(/^([\d.]+)(%|px)$/));
  const unit = sizes.find((size) => size)?.[2];
  if (written.some((width, index) => width && sizes[index]?.[2] !== unit))
    return 'unknown';
  const given = sizes.map((size) => (size ? Number(size[1]) : null));
  // Columns without a width share what the others leave of the row.
  const missing = given.filter((size) => size === null).length;
  const rest =
    (100 - given.reduce<number>((sum, size) => sum + (size ?? 0), 0)) / missing;
  if (missing > 0 && (unit !== '%' || rest <= 0)) return 'unknown';
  const widths = resolveColumnWidths(given.map((size) => size ?? rest));
  return widths?.some((width) => Math.abs(width - 1) > EQUAL_WIDTHS_TOLERANCE)
    ? widths
    : null;
};

const notionCallout = 'figure.callout,aside.callout';
const containerSource = notionCallout + ',blockquote[data-type="container"]';

export function readNotionBlocks({
  document,
  byPath,
  hasFile,
  warnings,
  hasIcon = () => false,
  resolvePage = (base, href) => byPath.get(localPath(base, href) ?? ''),
  linkedBlocks,
}: {
  document: Document;
  byPath: ReadonlyMap<string, NotionPageReference>;
  hasFile: (path: string) => boolean;
  /** Whether this image of the archive can be uploaded as an icon. */
  hasIcon?: (path: string) => boolean;
  warnings: Set<string>;
  resolvePage?: (base: string, href: string) => NotionPageReference | undefined;
  /** Notion IDs of blocks to mark, because a link points at them. */
  linkedBlocks?: Pick<ReadonlySet<string>, 'has'>;
}) {
  const isElement = (node: Node): node is Element => node.nodeType === 1;
  const nesting = { deepest: 0 };
  const references = new Set<string>();
  const placements = new Map<string, Set<string>>();
  const attachments = new Map<
    string,
    { path: string; name: string; mimeType: string; subtype: FileSubtype }
  >();
  const calloutDifferences: { path: string; code: string }[] = [];
  const calloutIssue = (path: string, code: string) => {
    calloutDifferences.push({ path, code });
    warnings.add('Notion Callout: ' + code + '; content was preserved.');
  };
  // Mark the block that a link to this element should lead to.
  const markLinked = (node: Element, content: JSONContent[]) => {
    const heading = node.matches('details')
      ? node.querySelector(':scope > summary > [id]')
      : null;
    const id = [node, heading]
      .map((element) => plainId(element?.id ?? ''))
      .find((id) => id && linkedBlocks?.has(id));
    let block = id ? content[0] : undefined;
    // Neighboring lists can become one, so the item stands for the list.
    if (block && /List$/.test(block.type!) && block.type !== 'columnList')
      block = block.content?.[0];
    if (
      block &&
      !/^(?:page|database|file|folder|text)$/.test(block.type!) &&
      !block.attrs?.importBlockId
    )
      block.attrs = { ...block.attrs, importBlockId: id };
  };
  // What the enclosing blocks give to the text now being read.
  let inherited: Marks = [];
  let callout: { colored: boolean } | null = null;
  const formatLost = (path: string) => {
    if (callout) calloutIssue(path, 'callout-format');
    else
      warnings.add(
        'Incompatible formatting on inline code was omitted; the text was kept.'
      );
  };
  const isColor = (mark: Marks[number]) =>
    mark.type === 'color' || mark.type === 'highlight';
  const withoutColor = (marks: Marks, type: 'color' | 'highlight'): Marks => [
    ...marks.filter((mark) => mark.type !== type),
    ...(type === 'color' && callout?.colored
      ? [{ type, attrs: { color: 'default' } }]
      : []),
  ];
  const readColorMarks = (node: Element, marks: Marks): Marks => {
    const found: { type: 'color' | 'highlight'; name: string }[] = [];
    const named = node.getAttribute('data-color');
    if (named) found.push({ type: 'color', name: named });
    for (const className of Array.from(node.classList)) {
      const match = /^(highlight|color)-([a-z]+)(_background)?$/.exec(
        className
      );
      if (!match || (match[1] === 'color' && (named || match[3]))) continue;
      // An explicit default is written over the color around it.
      if (match[1] === 'highlight' && match[2] === 'default')
        marks = withoutColor(marks, match[3] ? 'highlight' : 'color');
      else
        found.push({ type: match[3] ? 'highlight' : 'color', name: match[2]! });
    }
    for (const { type, name } of found) {
      const color = notionColor(name);
      if (!color) continue;
      marks = [
        ...marks.filter((mark) => mark.type !== type),
        { type, attrs: { [type]: color } },
      ];
    }
    return marks;
  };
  const inheritColor = (
    content: JSONContent[],
    color: string | null,
    base: string
  ) => {
    const visit = (block: JSONContent) => {
      // CodeBlock's real editor schema allows no marks; inline Code allows
      // only colors. Keep source text editable after serialization/reload.
      if (block.type === 'codeBlock') return;
      const code = block.marks?.find((mark) => mark.type === 'code');
      if (block.type === 'text' && code) {
        const colors = block.marks!.filter(isColor);
        if (block.marks!.length > 1 + colors.length)
          calloutIssue(base, 'callout-format');
        const reference = block.marks?.find((mark) => mark.type === 'link');
        const href = reference?.attrs?.href;
        const safe =
          typeof href === 'string' && href.startsWith('import:')
            ? href
            : safeCalloutLink(href);
        if (reference && safe) {
          // Prefer the recoverable reference to an incompatible decoration.
          block.marks = block.marks!.filter(
            (mark) => mark.type !== 'code' && mark.type !== 'link'
          );
          block.marks.push({
            type: 'link',
            attrs: { ...reference.attrs, href: safe },
          });
        } else {
          if (reference) calloutIssue(base, 'unusable-link');
          block.marks = [code, ...colors];
          return;
        }
      }
      if (
        color &&
        block.type === 'text' &&
        !block.marks?.some((mark) => mark.type === 'color')
      )
        block.marks = [
          ...(block.marks ?? []),
          { type: 'color', attrs: { color } },
        ];
      for (const child of block.content ?? []) visit(child);
    };
    content.forEach(visit);
  };
  /** A link to a file, which is not another CSV of an imported database. */
  const isFileLink = (link: Element, base: string) => {
    const href = link.getAttribute('href') ?? '';
    const target = localPath(base, href) ?? '';
    return (
      !byPath.has(target) &&
      hasFile(target) &&
      // An uploaded CSV can have the name of a database.
      (link.matches('.source > a') || !resolvePage(base, href))
    );
  };
  const fileBlock = (path: string, node: Element): JSONContent[] => {
    const figure = node.closest('figure');
    const name = fileName(
      figure?.getAttribute('data-attachment-name') ||
        node.getAttribute('data-notion-file-alias') ||
        node.getAttribute('download') ||
        node.getAttribute('title') ||
        path.split('/').at(-1)!
    );
    const declared = figure?.getAttribute('data-attachment-mime') || '';
    const mimeType = /^[a-z\d.+-]+\/[a-z\d.+-]+$/i.test(declared)
      ? declared
      : attachmentMime(path);
    const subtype = attachmentSubtype(mimeType);
    attachments.set(path, { path, name, mimeType, subtype });
    if (subtype === 'image') references.add(path);
    return [
      {
        type: 'file',
        attrs: {
          importAttachmentPath: path,
          ...(subtype === 'image'
            ? readImportedImageLayout(node.querySelector('img') ?? node, figure)
            : // Only an export of this app says this of other files.
              readImageLayout({
                imageAlign: figure?.getAttribute('data-image-align'),
              })),
        },
      },
    ];
  };
  const inline = (
    nodes: NodeListOf<ChildNode> | ChildNode[],
    base: string,
    marks: Marks = inherited
  ): JSONContent[] =>
    Array.from(nodes).flatMap((node): JSONContent[] => {
      if (node.nodeType === 3) {
        if (marks.some((mark) => mark.type === 'code')) {
          const reference = marks.find((mark) => mark.type === 'link');
          const href = reference?.attrs?.href;
          const safe =
            typeof href === 'string' && href.startsWith('import:')
              ? href
              : safeCalloutLink(href);
          const linked = !!reference && !!safe;
          const incompatible = marks.some((mark) =>
            linked
              ? mark.type === 'code'
              : mark.type !== 'code' && !isColor(mark)
          );
          if (incompatible) formatLost(base);
          if (reference && !safe) {
            if (callout) calloutIssue(base, 'unusable-link');
            else
              warnings.add(
                'An unusable inline code link was omitted; its text was kept.'
              );
          }
          marks = linked
            ? [
                ...marks.filter(
                  (mark) => mark.type !== 'code' && mark.type !== 'link'
                ),
                { type: 'link', attrs: { ...reference.attrs, href: safe } },
              ]
            : [{ type: 'code' }, ...marks.filter(isColor)];
        }
        return node.textContent
          ? [
              {
                type: 'text',
                text: node.textContent,
                ...(marks.length ? { marks } : {}),
              },
            ]
          : [];
      }
      if (!isElement(node)) return [];
      const tags: Record<string, string> = {
        STRONG: 'bold',
        B: 'bold',
        EM: 'italic',
        I: 'italic',
        S: 'strike',
        DEL: 'strike',
        CODE: 'code',
      };
      let next = marks;
      // Code takes the color put on it, and not the one of its block.
      if (node.tagName === 'CODE')
        next = marks.filter(
          (mark) =>
            !isColor(mark) ||
            (!inherited.includes(mark) && mark.attrs?.color !== 'default')
        );
      if (tags[node.tagName]) next = [...next, { type: tags[node.tagName]! }];
      if (isUnderlined(node) && !next.some((mark) => mark.type === 'underline'))
        next = [...next, { type: 'underline' }];
      next = readColorMarks(node, next);

      if (node.tagName === 'A') {
        const href = node.getAttribute('href') ?? '';
        const linked = linkedBlockId(href);
        const address = missingPageLink(node);
        const item =
          resolvePage(
            base,
            linked && href.startsWith('#')
              ? encodeURIComponent(base.split('/').at(-1)!)
              : href
          ) ??
          // The page can be in the archive at another place.
          (address ? resolvePage(base, address) : undefined);
        if (item)
          next = [
            ...next,
            {
              type: 'link',
              attrs: {
                href: `import:${item.path}`,
                ...(linked && { importBlockId: linked }),
              },
            },
          ];
        else if (safeLink(href))
          next = [...next, { type: 'link', attrs: { href } }];
        else if (address) {
          next = [...next, { type: 'link', attrs: { href: address } }];
          warnings.add(
            'Links to pages outside the export lead to those pages in Notion.'
          );
        } else if (href && !href.startsWith('#'))
          warnings.add(
            'Some local links are missing from the ZIP and were kept as text.'
          );
      }
      if (node.tagName === 'BR') return [{ type: 'hardBreak' }];
      if (
        node.matches(
          '[data-notion-inline-equation],.notion-text-equation-token'
        )
      ) {
        const source = equationSource(node)?.replace(/\s+/g, ' ');
        if (source) {
          warnings.add(equationWarning);
          // Inline code excludes other marks in the editor.
          return [{ type: 'text', text: source, marks: [{ type: 'code' }] }];
        }
      }
      return inline(node.childNodes, base, next);
    });
  /** A card becomes its linked title, with the description under it. */
  const readBookmark = (node: Element, base: string): JSONContent[] => {
    const line = (element: Element | null) =>
      element?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
    const whole = node.tagName === 'A';
    const target = whole ? node : node.querySelector('a[href]');
    const address = target?.getAttribute('href') ?? '';
    const card = document.createElement('p');
    const link = document.createElement('a');
    link.setAttribute('href', address);
    link.textContent =
      line(whole ? node.querySelector('.bookmark-title') : target) ||
      line(node.querySelector('.bookmark-href')) ||
      address;
    card.append(link);
    const description = line(node.querySelector('.bookmark-description'));
    if (description) card.append(document.createElement('br'), description);
    const content = inline(card.childNodes, base);
    // The preview picture belongs to the linked site. One the export carries
    // is kept; an address of another is not worth a line of its own.
    const pictures = Array.from(
      node.querySelectorAll('img.bookmark-image')
    ).flatMap((picture) => {
      const path = localPath(base, picture.getAttribute('src') ?? '');
      return path && hasFile(path) ? fileBlock(path, picture) : [];
    });
    return [
      ...(content.length ? [{ type: 'paragraph', content }] : []),
      ...pictures,
    ];
  };
  const blocks = (
    nodes: NodeListOf<ChildNode> | ChildNode[],
    base: string,
    depth = 0
  ): JSONContent[] => joinLists(separateBlocks(nodes, base, depth));
  const separateBlocks = (
    nodes: NodeListOf<ChildNode> | ChildNode[],
    base: string,
    depth: number
  ): JSONContent[] => {
    if (depth > nesting.deepest) nesting.deepest = depth;
    if (depth > maxNestingDepth) throw new NotionNestingError(base, depth);
    if (depth === 0) {
      // A database placed as itself is in the document once. A link to it
      // elsewhere on the page must stay a link, even when it comes first.
      const own =
        '[data-notion-import-database]:not([data-notion-import-database-view])';
      for (const node of Array.from(nodes)) {
        if (!isElement(node)) continue;
        for (const embed of [
          ...(node.matches(own) ? [node] : []),
          ...Array.from(node.querySelectorAll(own)),
        ]) {
          const placed = placements.get(base) ?? new Set<string>();
          placed.add(embed.getAttribute('data-notion-import-database')!);
          placements.set(base, placed);
        }
      }
    }
    const grouped: ChildNode[] = [];
    const isPageLink = (node: ChildNode) =>
      isElement(node) &&
      node.tagName === 'A' &&
      byPath.has(localPath(base, node.getAttribute('href') ?? '') ?? '');
    const isUnplacedChild = (link: ChildNode) => {
      const href = (link as Element).getAttribute('href') ?? '';
      const item = resolvePage(base, href);
      return (
        item?.parent === base &&
        !linkedBlockId(href) &&
        !placements.get(base)?.has(item.path)
      );
    };
    let run: ChildNode[] = [];
    const flush = () => {
      const holdsText = (node: ChildNode) => !!node.textContent?.trim();
      const isBreak = (node: ChildNode) =>
        isElement(node) && node.tagName === 'BR';
      const write = (nodes: ChildNode[]) => {
        if (!nodes.some((node) => holdsText(node) || isBreak(node))) return;
        const p = document.createElement('p');
        p.append(...nodes.map((node) => node.cloneNode(true)));
        grouped.push(p);
      };
      // A line that is nothing but links to pages can place a page here. The
      // same link within a sentence belongs to the sentence.
      const lines: ChildNode[][] = [[]];
      for (const node of run)
        if (isBreak(node)) lines.push([]);
        else lines.at(-1)!.push(node);
      let text: ChildNode[] = [];
      let afterPlaced = false;
      lines.forEach((line, index) => {
        const filled = line.filter(
          (node) => holdsText(node) || isPageLink(node)
        );
        if (
          filled.length > 0 &&
          filled.every(isPageLink) &&
          (filled.some(isUnplacedChild) || run.length === 1)
        ) {
          write(text);
          text = [];
          grouped.push(...filled);
          afterPlaced = true;
          return;
        }
        if (index > 0 && !afterPlaced) text.push(document.createElement('br'));
        text.push(...line);
        afterPlaced = false;
      });
      write(text);
      run = [];
    };
    for (const node of Array.from(nodes)) {
      const isReference =
        isElement(node) &&
        (contentMedia(node).length > 0 ||
          Array.from(
            node.matches('a[href]') ? [node] : node.querySelectorAll('a[href]')
          ).some((link) => isFileLink(link, base)));
      if (
        node.nodeType === 3 ||
        (isElement(node) &&
          !node.matches(bookmarkCard) &&
          (node.matches('strong,b,em,i,u,ins,s,del,code,span,a,br,time') ||
            (node.tagName === 'MARK' && !node.querySelector(blockElements))) &&
          !isReference)
      )
        run.push(node);
      else {
        flush();
        grouped.push(node);
      }
    }
    flush();
    const readBlock = (node: ChildNode): JSONContent[] => {
      if (node.nodeType === 3)
        return node.textContent?.trim()
          ? [
              {
                type: 'paragraph',
                content: [{ type: 'text', text: node.textContent }],
              },
            ]
          : [];
      if (!isElement(node)) return [];
      if (node.matches('script,style,link,meta')) return [];
      if (isLeftoverParagraph(node)) return [];
      if (isNestedUnderParagraph(node))
        return blocks(node.childNodes, base, depth + 1).map((block) => ({
          ...block,
          attrs: { ...block.attrs, indent: getBlockIndent(block.attrs) + 1 },
        }));
      if (node.matches('figure.equation')) {
        const text = equationSource(node);
        if (text) {
          warnings.add(equationWarning);
          return [
            {
              type: 'codeBlock',
              attrs: { language: 'latex' },
              content: [{ type: 'text', text }],
            },
          ];
        }
      }
      if (node.tagName === 'PRE') {
        const code = node.querySelector(':scope > code');
        const language = codeLanguage([node, code]);
        const source = (code ?? node).cloneNode(true) as Element;
        source.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
        const text = source.textContent ?? '';
        if (language === 'mermaid' && !text.trim())
          warnings.add(`Mermaid source was empty in ${base}.`);
        return [
          {
            type: 'codeBlock',
            ...(language && { attrs: { language } }),
            content: text ? [{ type: 'text', text }] : [],
          },
        ];
      }
      if (node.matches(containerSource)) {
        const native = node.tagName === 'BLOCKQUOTE';
        const copy = node.cloneNode(true) as Element;
        let icon: unknown = native ? node.getAttribute('data-icon') : null;
        // Set once the image is known to be in the archive. It is uploaded
        // when the page is written, and the block then takes its ID.
        let importIconPath: string | undefined;
        const readIconImage = (image: Element) => {
          const path = image.matches('img')
            ? localPath(base, image.getAttribute('src') ?? '')
            : null;
          if (path && hasIcon(path)) importIconPath = path;
          else icon = { type: 'unsupported' };
        };
        const issues = new Set<string>();
        if (native) {
          const image = copy.querySelector(':scope > img[data-container-icon]');
          if (image) readIconImage(image);
          image?.remove();
        } else {
          const meaningful = Array.from(copy.childNodes).filter(
            (child) => child.nodeType !== 3 || child.textContent?.trim()
          );
          const first = meaningful[0];
          const next = meaningful[1];
          if (first && isElement(first)) {
            const inner = first.matches('.icon')
              ? first
              : first.tagName === 'DIV' &&
                  first.children.length === 1 &&
                  first.firstElementChild?.matches('.icon') &&
                  Array.from(first.childNodes).every(
                    (child) => isElement(child) || !child.textContent?.trim()
                  )
                ? first.firstElementChild
                : null;
            if (inner) {
              const iconChildren = Array.from(inner.childNodes).filter(
                (child) => isElement(child) || child.textContent?.trim()
              );
              const singleGraphic =
                inner.matches('img,svg') ||
                (inner.matches('span,div') &&
                  iconChildren.length === 1 &&
                  isElement(iconChildren[0]!) &&
                  iconChildren[0]!.matches('img,svg'));
              const textOnly =
                !inner.matches('img,svg,object,video,audio') &&
                Array.from(inner.childNodes).every(
                  (child) => child.nodeType === 3
                );
              if (textOnly) {
                const text = inner.textContent?.trim() || null;
                if (!text || calloutAppearance(text, null).attrs.icon) {
                  // An aside names its emoji in an attribute of an empty span.
                  icon = text ?? inner.getAttribute('data-emoji');
                  first.remove();
                } else {
                  // A styled body label must not be discarded as decoration.
                  issues.add('callout-icon');
                  issues.add('callout-structure');
                }
              } else if (
                first.tagName === 'DIV' &&
                next &&
                isElement(next) &&
                next.tagName === 'DIV' &&
                singleGraphic
              ) {
                // A proven leading icon slot; never copy or fetch its URL.
                readIconImage(
                  inner.matches('img,svg')
                    ? inner
                    : (iconChildren[0] as Element)
                );
                first.remove();
              } else issues.add('callout-structure');
            }
          }
        }
        const color = native
          ? node.getAttribute('data-block-background')
            ? node.getAttribute('data-block-background') + '_background'
            : node.getAttribute('data-notion-callout-color')
          : (Array.from(node.classList)
              .find((name) => name.startsWith('block-color-'))
              ?.replace('block-color-', '') ??
            ((node as HTMLElement).style?.backgroundColor ||
            (node as HTMLElement).style?.color
              ? 'unsupported-style'
              : null));
        const appearance = calloutAppearance(icon, color);
        appearance.differences.forEach((code) => issues.add(code));
        for (const code of node
          .getAttribute('data-notion-callout-differences')
          ?.split(' ') ?? [])
          if (
            [
              'callout-icon',
              'callout-color',
              'callout-attributes',
              'callout-structure',
            ].includes(code)
          )
            issues.add(code);
        for (const code of issues) calloutIssue(base, code);
        const outer = { callout, inherited };
        callout = {
          colored: !!appearance.textColor || outer.callout?.colored === true,
        };
        if (appearance.textColor) inherited = [];
        const content = blocks(copy.childNodes, base, depth + 1);
        ({ callout, inherited } = outer);
        inheritColor(content, appearance.textColor, base);
        return [
          {
            type: 'blockquote',
            attrs: {
              ...appearance.attrs,
              ...(importIconPath && { importIconPath }),
            },
            content: content.length ? content : [{ type: 'paragraph' }],
          },
        ];
      }
      if (node.tagName === 'CALLOUT' || node.matches('.callout'))
        calloutIssue(base, 'callout-structure');
      if (node.matches(bookmarkCard)) return readBookmark(node, base);
      // An embed the export could not name is its bare address.
      const address = node.matches('.source') ? node.textContent!.trim() : '';
      if (!node.children.length && /^https?:\/\/\S+$/i.test(address)) {
        const link = document.createElement('a');
        link.setAttribute('href', address);
        link.textContent = address;
        return [{ type: 'paragraph', content: inline([link], base) }];
      }
      if (node.matches('figure') && contentMedia(node).length > 0) {
        const sources = new Set(
          contentMedia(node, mediaSources)
            .map((source) =>
              localPath(
                base,
                source.getAttribute('src') ?? source.getAttribute('data') ?? ''
              )
            )
            .filter(Boolean)
        );
        const children = Array.from(node.childNodes).flatMap((child) => {
          if (!isElement(child) || child.tagName !== 'FIGCAPTION')
            return [child];
          const caption = child.cloneNode(true) as Element;
          caption.querySelectorAll('a[href]').forEach((a) => {
            if (sources.has(localPath(base, a.getAttribute('href') ?? '')))
              a.remove();
          });
          return caption.textContent?.trim() ? [caption as ChildNode] : [];
        });
        return blocks(children, base, depth + 1);
      }
      const inlineDatabase = node.getAttribute('data-notion-import-database');
      if (inlineDatabase && byPath.get(inlineDatabase)?.kind === 'database')
        return [
          {
            type: 'database',
            attrs: {
              importTarget: inlineDatabase,
              inline: true,
              ...(node.hasAttribute('data-notion-import-database-view') && {
                importLinkedView: true,
              }),
            },
          },
        ];
      // Notion's own chrome. The thing it decorates is imported from what it
      // is, so the glyph itself is dropped rather than kept as a file nobody
      // asked for or, where the export does not carry it, as a bare URL.
      if (isNotionDecoration(node)) return [];
      if (node.matches(media)) {
        const source =
          node.getAttribute('src') ??
          node.getAttribute('data') ??
          node.querySelector('source')?.getAttribute('src') ??
          '';
        const path = localPath(base, source);
        if (path && hasFile(path)) return fileBlock(path, node);
        warnings.add(
          node.tagName === 'IFRAME'
            ? 'Embedded content was kept as a link to its address.'
            : 'An external or missing media file was kept as a text link; it was not downloaded.'
        );
        const href = safeLink(source.replace(/^\/\//, 'https://'));
        return [
          {
            type: 'paragraph',
            content: [
              {
                type: 'text',
                text: node.getAttribute('alt') || href || '[Media unavailable]',
                ...(href ? { marks: [{ type: 'link', attrs: { href } }] } : {}),
              },
            ],
          },
        ];
      }
      if (node.tagName === 'A') {
        const href = node.getAttribute('href') ?? '';
        const target = localPath(base, href);
        const item = resolvePage(base, href);
        if (target && isFileLink(node, base)) return fileBlock(target, node);
        if (
          item &&
          item.parent === base &&
          !linkedBlockId(href) &&
          !placements.get(base)?.has(item.path)
        ) {
          if (!placements.has(base)) placements.set(base, new Set());
          placements.get(base)!.add(item.path);
          return [
            {
              type: item.kind === 'database' ? 'database' : 'page',
              attrs: {
                importTarget: item.path,
                inline: node.getAttribute('data-inline') === 'true',
              },
            },
          ];
        }
        if (item) return [{ type: 'paragraph', content: inline([node], base) }];
      }
      if (node.matches('.column-list, [data-type="column_list"]')) {
        const columns = Array.from(node.children);
        if (
          columns.length >= 2 &&
          columns.every((column) =>
            column.matches('.column, [data-type="column"]')
          ) &&
          Array.from(node.childNodes).every(
            (child) => child.nodeType !== 3 || !child.textContent?.trim()
          )
        ) {
          const contents = columns.map((column) =>
            blocks(column.childNodes, base, depth + 2)
          );
          const filled = contents.filter((content) => !isBlank(content));
          if (
            columns.some(
              (column, index) =>
                isBlank(contents[index]!) &&
                (column.textContent?.trim() ||
                  column.querySelector(':not(p,br,div,span)'))
            )
          )
            warnings.add(
              'A column is empty because its content could not be imported.'
            );
          // A lone column would keep its content at a part of the page's width.
          if (filled.length < 2) return filled[0] ?? [];
          const widths = readColumnWidths(columns);
          if (widths === 'unknown')
            warnings.add(
              'Custom column widths were converted to equal widths.'
            );
          return [
            {
              type: 'columnList',
              content: contents.map((content, position) => ({
                type: 'column',
                ...(Array.isArray(widths) && {
                  attrs: { width: widths[position] },
                }),
                content: content.length ? content : [{ type: 'paragraph' }],
              })),
            },
          ];
        }
        warnings.add(
          'An unrecognized column layout was imported in reading order.'
        );
      }
      if (node.tagName === 'DETAILS') {
        const summary = Array.from(node.children).find(
          (child) => child.tagName === 'SUMMARY'
        );
        const heading =
          summary?.children.length === 1 ? summary.firstElementChild : null;
        const headingTag = heading?.tagName.match(/^H([1-4])$/);
        // A heading inside the summary is explicit evidence of a toggle heading.
        // Keep the actual summary as the original paragraph-shaped block.
        const headingLevel = getToggleHeadingLevel(
          Math.min(3, Number(headingTag?.[1]))
        );
        if (headingTag?.[1] === '4')
          warnings.add('Toggle heading level 4 was converted to level 3.');
        return [
          {
            type: 'toggle',
            ...(headingLevel && { attrs: { headingLevel } }),
            content: [
              {
                type: 'paragraph',
                content: summary ? inline(summary.childNodes, base) : [],
              },
              ...blocks(
                Array.from(node.childNodes).filter(
                  (child) => child !== summary
                ),
                base,
                depth + 1
              ),
            ],
          },
        ];
      }
      // A view of a database elsewhere shows that database's name by itself,
      // so the title above an exported table would repeat it.
      if (node.matches('h4.collection-title')) {
        const views = node.parentElement!.querySelectorAll(
          ':scope > .collection-content-wrapper > [data-notion-import-database-view]'
        );
        const shown =
          views.length === 1
            ? byPath.get(views[0]!.getAttribute('data-notion-import-database')!)
            : undefined;
        const plain = (text?: string | null) =>
          text?.normalize('NFKC').replace(/\s+/g, ' ').trim();
        if (
          shown?.kind === 'database' &&
          shown.name &&
          plain(shown.name) === plain(node.textContent)
        )
          return [];
      }
      if (node.matches('h1,h2,h3,h4,h5,h6,p,pre,hr')) {
        // The title of an embedded database is Notion's own, not a heading.
        if (node.matches('h4,h5,h6') && !node.matches('.collection-title'))
          warnings.add('Headings below level 3 were converted to level 3.');
        // Image-only paragraphs must remain image blocks.
        if (
          contentMedia(node).length > 0 ||
          (node.tagName === 'P' &&
            Array.from(node.querySelectorAll('a[href]')).some((a) =>
              isFileLink(a, base)
            ))
        )
          return blocks(node.childNodes, base, depth + 1);
        const only = node.children.length === 1 ? node.children[0] : null;
        if (
          node.tagName === 'P' &&
          only?.tagName === 'A' &&
          node.textContent?.trim() === only.textContent?.trim()
        ) {
          const target = localPath(base, only.getAttribute('href') ?? '');
          if (target && byPath.has(target))
            return blocks([only as ChildNode], base, depth + 1);
        }
        const type =
          (
            {
              H1: 'heading1',
              H2: 'heading2',
              H3: 'heading3',
              H4: 'heading3',
              H5: 'heading3',
              H6: 'heading3',
              PRE: 'codeBlock',
              HR: 'horizontalRule',
            } as Record<string, string>
          )[node.tagName] ?? 'paragraph';
        // Written by an export of this app; text from Notion has none.
        const textAlign = readTextAlign(node.getAttribute('data-text-align'));
        return [
          {
            type,
            ...(textAlign && { attrs: { textAlign } }),
            content:
              type === 'horizontalRule' ? [] : inline(node.childNodes, base),
          },
        ];
      }
      if (node.matches('ul,ol'))
        return readList(node, blocks(node.childNodes, base, depth + 1));
      if (node.tagName === 'LI') {
        const checkbox = leadingCheckbox(node);
        const content = withFirstLine(
          blocks(
            Array.from(node.childNodes).filter((child) => child !== checkbox),
            base,
            depth + 1
          )
        );
        if (!checkbox) return [{ type: 'listItem', content }];
        // The space that stood between the checkbox and its text.
        const first = content[0]!.content?.[0];
        if (first?.type === 'text') {
          first.text = first.text!.trimStart();
          if (!first.text) content[0]!.content!.shift();
        }
        const checked =
          checkbox.hasAttribute('checked') || checkbox.matches('.checkbox-on');
        return [{ type: 'taskItem', attrs: { checked }, content }];
      }
      const container = (
        {
          BLOCKQUOTE: 'blockquote',
          TABLE: 'table',
          TR: 'tableRow',
          TH: 'tableHeader',
          TD: 'tableCell',
        } as Record<string, string>
      )[node.tagName];
      if (container) {
        let content = blocks(node.childNodes, base, depth + 1);
        if (
          ['blockquote', 'tableCell', 'tableHeader'].includes(container) &&
          !content.length
        )
          content = [{ type: 'paragraph' }];
        const width = node.matches('td,th') ? cellWidth(node) : null;
        return [
          {
            type: container,
            ...(width && { attrs: { colwidth: [width] } }),
            content,
          },
        ];
      }
      if (node.tagName === 'INPUT') {
        warnings.add('Checkbox inputs are imported as text/list content.');
        return [];
      }
      if (!node.matches(wrappers))
        warnings.add(
          `Unrecognized content (${node.tagName.toLowerCase()}) was imported as the text it holds.`
        );
      const content = blocks(node.childNodes, base, depth + 1);
      if (node.tagName === 'FIGURE' && !content.length)
        warnings.add(
          'An embed or file without an address in the export was left out.'
        );
      return content;
    };
    const result = grouped.flatMap((node): JSONContent[] => {
      if (!isElement(node)) return readBlock(node);
      const outer = inherited;
      // The parser moved what is nested under a paragraph out of its color.
      const textColor = blockColor(
        isNestedUnderParagraph(node) ? node.previousElementSibling! : node,
        /^block-color-([a-z]+)$/
      );
      if (textColor)
        inherited = [
          ...inherited.filter((mark) => mark.type !== 'color'),
          { type: 'color', attrs: { color: textColor } },
        ];
      if (node.tagName === 'MARK') inherited = readColorMarks(node, inherited);
      const content = readBlock(node);
      markLinked(node, content);
      inherited = outer;
      const background = blockColor(node, /^block-color-([a-z]+)_background$/);
      return background
        ? content.map((block) => withBackground(block, background))
        : content;
    });
    if (depth === 0) {
      const clearDefault = (node: JSONContent) => {
        if (node.marks)
          node.marks = node.marks.filter(
            (mark) => mark.type !== 'color' || mark.attrs?.color !== 'default'
          );
        node.content?.forEach(clearDefault);
      };
      result.forEach(clearDefault);
    }
    return result;
  };
  return { blocks, references, attachments, nesting, calloutDifferences };
}

export const parseNotionCsv = (text: string): string[][] => {
  const rows: string[][] = [];
  let row: string[] = [],
    cell = '',
    quoted = false;
  text = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') {
      if (quoted && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (quoted || cell === '') quoted = !quoted;
      else cell += c;
    } else if (!quoted && (c === ',' || c === '\r' || c === '\n')) {
      row.push(cell);
      cell = '';
      if (c !== ',') {
        // Only an empty line is no row. A row without any value is still one.
        if (row.length > 1 || row[0]) rows.push(row);
        row = [];
        if (c === '\r' && text[i + 1] === '\n') i++;
      }
    } else cell += c;
  }
  if (quoted) throw new Error('A CSV has an unterminated quoted field.');
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
};
