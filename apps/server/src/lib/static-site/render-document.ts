import {
  compareString,
  getBlockIndent,
  isLinkAddress,
  readContainerEmoji,
  readContainerImage,
  resolveColumnWidths,
  type Block,
  type BlockLeaf,
  type RichTextContent,
} from '@colanode/core';
import {
  classes,
  colorClass,
  escapeHtml,
  tag,
} from '@colanode/server/lib/static-site/html';

export type SiteLink = {
  href: string;
  name: string;
  kind: 'page' | 'folder' | 'database' | 'record';
};

export type SiteFileLink = {
  name: string;
  mimeType: string;
  subtype: string;
  size: number;
  /** Null when the file is not in the export, and then `problem` says why. */
  href: string | null;
  problem?: string;
};

/** What a body may refer to. Whatever is not exported comes back as null. */
export type SiteReferences = {
  link: (id: string) => SiteLink | null;
  file: (id: string) => SiteFileLink | null;
  /** The address of an uploaded icon, or null when it could not be read. */
  icon: (id: string) => string | null;
  person: (id: string) => string;
  /** Draws a database that stands open in the text. */
  database: (id: string, viewId: string | null) => string | null;
};

const notIncluded = (what: string) =>
  tag('p', { class: 'missing' }, `${what} is not in this export`);

const initial = (name: string) => [...name.trimStart()][0] ?? '?';

export const renderNodeLink = ({ href, name, kind }: SiteLink): string =>
  tag(
    'a',
    { class: 'node-link', href },
    tag(
      'span',
      { class: `avatar avatar-${kind}`, 'aria-hidden': 'true' },
      escapeHtml(initial(name))
    ),
    tag('span', {}, escapeHtml(name || 'Unnamed'))
  );

const formatSize = (bytes: number) =>
  bytes >= 1_000_000
    ? `${(bytes / 1_000_000).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1000))} KB`;

const alignments = new Set(['center', 'right']);
const readAlign = (value: unknown) =>
  typeof value === 'string' && alignments.has(value) ? value : null;

/** The same widths as the app accepts: a length in pixels or a share. */
const readImageWidth = (value: unknown): string | null => {
  const match =
    typeof value === 'string'
      ? /^(\d+(?:\.\d+)?)(px|%)?$/.exec(value.trim())
      : null;
  if (!match) return null;
  const size = Number(match[1]);
  const unit = match[2] ?? 'px';
  return size > 0 && size <= (unit === '%' ? 100 : 10_000)
    ? `${size}${unit}`
    : null;
};

export const renderFile = (
  file: SiteFileLink,
  attrs?: Record<string, unknown> | null
): string => {
  const align = readAlign(attrs?.imageAlign);
  const box = { class: classes('file', align && `align-${align}`) };
  if (!file.href)
    return tag(
      'div',
      box,
      tag('span', { class: 'file-name' }, escapeHtml(file.name)),
      tag(
        'span',
        { class: 'missing' },
        escapeHtml(file.problem ?? 'Not in this export')
      )
    );
  if (file.subtype === 'image') {
    const width = readImageWidth(attrs?.imageWidth);
    return tag(
      'div',
      box,
      tag(
        'a',
        { href: file.href, class: width ? 'image sized' : 'image' },
        tag('img', {
          src: file.href,
          alt: file.name,
          loading: 'lazy',
          style: width && `width:${width}`,
        })
      )
    );
  }
  const player =
    file.subtype === 'video' || file.subtype === 'audio'
      ? tag(file.subtype, {
          src: file.href,
          controls: true,
          preload: 'none',
          class: 'player',
        })
      : '';
  return tag(
    'div',
    box,
    player,
    tag(
      'a',
      { class: 'file-row', href: file.href, download: file.name },
      tag('span', { class: 'file-icon', 'aria-hidden': 'true' }),
      tag('span', { class: 'file-name' }, escapeHtml(file.name)),
      tag('span', { class: 'file-size' }, formatSize(file.size))
    )
  );
};

/** The part of an address that names a page of the app, if it does. */
const readNodeAddress = (address: string) => {
  try {
    const url = new URL(address, 'https://relative.invalid');
    const id = url.pathname.split('/').filter(Boolean).at(-1);
    return {
      id: id ? decodeURIComponent(id) : null,
      isRelative: url.hostname === 'relative.invalid',
      block: /^#block=(.+)$/.exec(url.hash)?.[1] ?? null,
    };
  } catch {
    return { id: null, isRelative: true, block: null };
  }
};

const inkColors = new Set(['black', 'navy']);

const applyMark = (
  html: string,
  mark: NonNullable<BlockLeaf['marks']>[number],
  references: SiteReferences
): string => {
  switch (mark.type) {
    case 'bold':
      return tag('strong', {}, html);
    case 'italic':
      return tag('em', {}, html);
    case 'underline':
      return tag('u', {}, html);
    case 'strike':
      return tag('s', {}, html);
    case 'code':
      return tag('code', {}, html);
    case 'color': {
      const color = mark.attrs?.color;
      const ink =
        typeof color === 'string' && inkColors.has(color)
          ? `ink-${color}`
          : colorClass('ink', color);
      return ink ? tag('span', { class: ink }, html) : html;
    }
    case 'highlight': {
      const fill = colorClass('fill', mark.attrs?.highlight);
      return fill ? tag('span', { class: fill }, html) : html;
    }
    case 'link': {
      const address: unknown = mark.attrs?.href;
      if (!isLinkAddress(address)) return html;
      const { id, isRelative, block } = readNodeAddress(address);
      const target = id ? references.link(id) : null;
      if (target)
        return tag(
          'a',
          {
            class: 'text-link',
            href: target.href + (block ? `#${block}` : ''),
          },
          html
        );
      // An address without a site only leads somewhere inside the app.
      if (isRelative) return html;
      return tag(
        'a',
        {
          class: 'text-link',
          href: address.trim(),
          target: '_blank',
          rel: 'noopener noreferrer',
        },
        html
      );
    }
    default:
      return html;
  }
};

const renderLeaf = (leaf: BlockLeaf, references: SiteReferences): string => {
  let html = '';
  if (leaf.type === 'text') html = escapeHtml(leaf.text);
  else if (leaf.type === 'hardBreak') html = '<br>';
  else if (leaf.type === 'mention' && typeof leaf.attrs?.target === 'string')
    html = tag(
      'span',
      { class: 'mention' },
      escapeHtml(references.person(leaf.attrs.target))
    );
  for (const mark of leaf.marks ?? []) html = applyMark(html, mark, references);
  return html;
};

const renderExternal = (value: unknown): string => {
  const { sourceUrl, provider, fileId } = (value ?? {}) as Record<
    string,
    unknown
  >;
  if (typeof sourceUrl !== 'string') return '';
  let url: URL;
  try {
    url = new URL(sourceUrl);
  } catch {
    return '';
  }
  if (url.protocol !== 'https:' || url.username || url.password) return '';
  if (provider === 'direct-image')
    return tag('img', {
      class: 'external',
      src: url.href,
      alt: 'Externally hosted image',
      loading: 'lazy',
      referrerpolicy: 'no-referrer',
    });
  if (
    provider !== 'drive' ||
    typeof fileId !== 'string' ||
    !/^[A-Za-z0-9_-]+$/.test(fileId)
  )
    return '';
  const key = url.searchParams.get('resourcekey');
  return tag('iframe', {
    class: 'external',
    title: 'Google Drive media preview',
    src:
      `https://drive.google.com/file/d/${fileId}/preview` +
      (key ? `?resourcekey=${encodeURIComponent(key)}` : ''),
    loading: 'lazy',
    referrerpolicy: 'no-referrer',
    sandbox: 'allow-scripts allow-same-origin',
    allowfullscreen: true,
  });
};

const headingLevel = (value: unknown) =>
  value === 1 || value === 2 || value === 3 ? value : null;

const columnTracks = (widths: unknown[]) =>
  resolveColumnWidths(widths)
    ?.map(
      (share, _, { length }) => `minmax(min(64px, ${50 / length}%), ${share}fr)`
    )
    .join(' ');

const hasContent = (content: RichTextContent | null) =>
  content !== null && Object.keys(content.blocks).length > 0;

const renderContainerIcon = (icon: unknown, references: SiteReferences) => {
  const emoji = readContainerEmoji(icon);
  if (emoji) return tag('span', { class: 'container-icon' }, escapeHtml(emoji));
  const image = readContainerImage(icon);
  if (!image) return '';
  const src = references.icon(image);
  // The place stays, so that the text stands where it does in the app.
  return tag(
    'span',
    { class: 'container-icon container-icon-image' },
    src ? tag('img', { src, alt: '' }) : ''
  );
};

/**
 * Draws a body the way the app draws it for a reader. Every text and address
 * in it was written by a person, and none of it is taken over as HTML.
 */
export const renderDocument = (
  documentId: string,
  content: RichTextContent | null,
  references: SiteReferences
): string => {
  if (!content || !hasContent(content)) return '';
  const byParent = new Map<string, Block[]>();
  for (const block of Object.values(content.blocks)) {
    const siblings = byParent.get(block.parentId);
    if (siblings) siblings.push(block);
    else byParent.set(block.parentId, [block]);
  }
  const drawn = new Set<string>([documentId]);

  const childrenOf = (id: string) =>
    (byParent.get(id) ?? []).sort((a, b) => compareString(a.index, b.index));
  const inside = (id: string) => childrenOf(id).map(renderBlock).join('');
  const leaves = (block: Block) =>
    (block.content ?? []).map((leaf) => renderLeaf(leaf, references)).join('');

  const renderCell = (name: 'td' | 'th', block: Block) => {
    const span = (value: unknown) =>
      typeof value === 'number' && Number.isInteger(value) && value > 1
        ? Math.min(value, 1000)
        : null;
    const width = Array.isArray(block.attrs?.colwidth)
      ? block.attrs.colwidth[0]
      : block.attrs?.colwidth;
    return tag(
      name,
      {
        colspan: span(block.attrs?.colspan),
        rowspan: span(block.attrs?.rowspan),
        class: classes(
          colorClass('fill', block.attrs?.backgroundColor),
          readAlign(block.attrs?.align) && `text-${block.attrs?.align}`
        ),
        style: `min-width:${
          typeof width === 'number' && width > 0
            ? Math.min(Math.max(width, 100), 500)
            : 100
        }px`,
      },
      inside(block.id)
    );
  };

  const renderBody = (block: Block): string => {
    const { id, attrs } = block;
    const align = readAlign(attrs?.textAlign);
    const look = {
      id,
      class: classes(
        align && `text-${align}`,
        colorClass('fill', attrs?.blockBackground)
      ),
    };
    switch (block.type) {
      case 'paragraph':
        return (
          renderExternal(attrs?.externalRef) + tag('p', look, leaves(block))
        );
      case 'heading1':
        return tag('h1', look, leaves(block));
      case 'heading2':
        return tag('h2', look, leaves(block));
      case 'heading3':
        return tag('h3', look, leaves(block));
      case 'bulletList':
        return tag('ul', { id }, inside(id));
      case 'orderedList':
        return tag(
          'ol',
          {
            id,
            start: typeof attrs?.start === 'number' ? attrs.start : null,
            type: ['a', 'i', 'A', 'I', '1'].includes(attrs?.type)
              ? attrs?.type
              : null,
          },
          inside(id)
        );
      case 'listItem':
        return tag('li', look, inside(id));
      case 'taskList':
        return tag('ul', { id, class: 'tasks' }, inside(id));
      case 'taskItem': {
        const checked = attrs?.checked === true;
        return tag(
          'li',
          { ...look, class: classes(look.class, checked && 'done') },
          tag('input', {
            type: 'checkbox',
            checked,
            disabled: true,
            'aria-label': 'Task completion',
          }),
          tag('div', {}, inside(id))
        );
      }
      case 'blockquote': {
        return attrs?.container === true
          ? tag(
              'blockquote',
              { ...look, class: classes('container', look.class) },
              // Kept apart from the text, as in the app.
              renderContainerIcon(attrs.icon, references),
              tag('div', {}, inside(id))
            )
          : tag('blockquote', look, inside(id));
      }
      case 'codeBlock':
        return tag(
          'div',
          { ...look, class: classes('code-block', look.class) },
          tag(
            'div',
            { class: 'code-language' },
            escapeHtml(attrs?.language ?? 'plaintext')
          ),
          tag(
            'pre',
            {},
            tag(
              'code',
              {},
              escapeHtml(
                (block.content ?? []).map((leaf) => leaf.text ?? '').join('')
              )
            )
          )
        );
      case 'horizontalRule':
        return tag('hr', { id });
      case 'table':
        return tag(
          'div',
          { class: 'text-table', id },
          tag('table', {}, tag('tbody', {}, inside(id)))
        );
      case 'tableRow':
        return tag('tr', {}, inside(id));
      case 'tableHeader':
        return renderCell('th', block);
      case 'tableCell':
        return renderCell('td', block);
      case 'toggle': {
        const [summary, ...rest] = childrenOf(id);
        const level = headingLevel(attrs?.headingLevel);
        if (summary) drawn.add(summary.id);
        // The first line is a plain block. Anything else would be cut short.
        const title = summary
          ? leaves(summary) || inside(summary.id) || 'Details'
          : 'Details';
        return tag(
          'details',
          look,
          tag(
            'summary',
            {},
            level
              ? tag(
                  'span',
                  {
                    role: 'heading',
                    'aria-level': level,
                    class: `heading${level}`,
                  },
                  title
                )
              : title
          ),
          tag('div', { class: 'toggle-body' }, rest.map(renderBlock).join(''))
        );
      }
      case 'columnList': {
        const tracks = columnTracks(
          childrenOf(id).map((column) => column.attrs?.width)
        );
        return tag(
          'div',
          { class: 'columns', id },
          tag(
            'div',
            { style: tracks && `grid-template-columns:${tracks}` },
            inside(id)
          )
        );
      }
      case 'column':
        return tag('div', { class: 'column' }, inside(id));
      case 'file': {
        const file = references.file(id);
        return file ? renderFile(file, attrs) : notIncluded('A file');
      }
      case 'page':
      case 'folder': {
        const target = references.link(id);
        return target ? renderNodeLink(target) : notIncluded('A page');
      }
      case 'database': {
        const source = attrs?.sourceDatabaseId;
        const isLinked = typeof source === 'string' && source !== '';
        if (isLinked || attrs?.inline)
          return (
            references.database(
              isLinked ? source : id,
              isLinked && typeof attrs?.sourceViewId === 'string'
                ? attrs.sourceViewId
                : null
            ) ?? notIncluded('A database')
          );
        const target = references.link(id);
        return target ? renderNodeLink(target) : notIncluded('A database');
      }
      default:
        // Text of a block this version does not know is still worth reading.
        return leaves(block) || inside(id);
    }
  };

  const renderBlock = (block: Block): string => {
    // Blocks come from clients, which could name each other as parents.
    if (drawn.has(block.id)) return '';
    drawn.add(block.id);
    const html = renderBody(block);
    const indent = getBlockIndent(block.attrs);
    return indent && html
      ? tag(
          'div',
          { style: `margin-inline-start:min(${indent * 1.5}rem, 60%)` },
          html
        )
      : html;
  };

  return inside(documentId);
};
