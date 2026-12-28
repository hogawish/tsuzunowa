import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';

import {
  compareString,
  createSiteList,
  type FieldAttributes,
  generateFractionalIndex,
  readContainerImage,
  SITE_LIST,
  SITE_UPDATE_ROOT,
  type SiteList,
  type SiteListFile,
  type StaticSiteProblem,
  type StaticSiteUpdate,
} from '@colanode/core';
import { createLogger } from '@colanode/server/lib/logger';
import {
  escapeHtml,
  siteHref,
  tag,
} from '@colanode/server/lib/static-site/html';
import {
  createSiteKey,
  readBodies,
  type Site,
  type SiteEntry,
  type SiteFile,
} from '@colanode/server/lib/static-site/read-site';
import {
  renderDatabase,
  renderValue,
  type SiteDatabaseReferences,
} from '@colanode/server/lib/static-site/render-database';
import {
  renderDocument,
  renderFile,
  renderNodeLink,
  type SiteFileLink,
  type SiteReferences,
} from '@colanode/server/lib/static-site/render-document';
import { createTurns, inTurns } from '@colanode/server/lib/static-site/turns';
import type { ZipWriter } from '@colanode/server/lib/static-site/zip-writer';
import {
  staticSiteScript,
  staticSiteSidebar,
  staticSiteStyle,
} from '@colanode/server/templates/static-site';

const logger = createLogger('server:static-site');

export type SiteProgress = {
  pages: number;
  totalPages: number;
  files: number;
  totalFiles: number;
  bytes: number;
  totalBytes: number;
};

const CONTENTS = 'contents.html';
const PROBLEMS = 'missing-files.html';
const BODY_BATCH = 50;

// Only the files of the export run or load, apart from pictures and previews
// that a page shows from elsewhere, as it does in the app.
const policy = [
  "default-src 'none'",
  "img-src 'self' file: data: https:",
  "media-src 'self' file:",
  "style-src 'self' file: 'unsafe-inline'",
  "script-src 'self' file:",
  'frame-src https://drive.google.com',
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

/** One line of the sidebar, as the script of the export reads it. */
type SidebarItem = {
  path: string;
  name: string;
  kind: SiteEntry['kind'];
  views?: { name: string; layout: string }[];
  children?: SidebarItem[];
};

const renderShell = (
  path: string,
  title: string,
  body: string,
  /** The line of the sidebar this page belongs to. */
  current: string | null = null
): string =>
  '<!doctype html>\n' +
  tag(
    'html',
    {},
    tag(
      'head',
      {},
      tag('meta', { charset: 'utf-8' }),
      tag('meta', {
        name: 'viewport',
        content: 'width=device-width, initial-scale=1',
      }),
      tag('meta', {
        'http-equiv': 'Content-Security-Policy',
        content: policy,
      }),
      tag('title', {}, escapeHtml(title)),
      tag('link', {
        rel: 'stylesheet',
        href: siteHref('assets/site.css', path),
      })
    ),
    tag(
      'body',
      { 'data-base': siteHref('', path), 'data-current': current },
      tag('script', { src: siteHref('assets/sidebar.js', path) }),
      tag('main', {}, body),
      tag('script', { src: siteHref('assets/site.js', path) })
    )
  );

/**
 * The pages, folders and databases of the export as the sidebar of the app has
 * them, with the exported page at the top. Rows have no line there. It is made
 * of what is exported only, so that it tells nobody of anything else.
 */
const buildSidebar = (site: Site) => {
  const lines = new Set<string>();
  const build = (id: string): SidebarItem[] => {
    const entry = site.entries.get(id);
    if (!entry || lines.has(id)) return [];
    lines.add(id);
    const space = entry.tree[0];
    const placed = space?.type === 'space' ? space.children : undefined;
    const indexes = new Map<string, string>();
    let last: string | null = null;
    // The app orders them like this. See sortSpaceChildren.
    for (const child of [...entry.children].sort(compareString)) {
      last = generateFractionalIndex(last, null);
      indexes.set(child, placed?.[child]?.index ?? last);
    }
    const children = [...indexes.keys()]
      .sort((a, b) => compareString(indexes.get(a), indexes.get(b)))
      .flatMap(build);
    const views = (site.databases.get(id)?.selected.views ?? [])
      .filter((view) => !isInline(site, id, view.id))
      .map(({ name, layout }) => ({ name, layout }));
    return [
      {
        path: entry.path,
        name: entry.name,
        kind: entry.kind,
        ...(views.length && { views }),
        ...(children.length && { children }),
      },
    ];
  };
  const [root] = build(site.rootId);
  const others = [...site.entries.values()]
    .filter(({ kind, followed }) => kind === 'database' && !followed)
    .flatMap(({ id }) => build(id));

  /** The page itself, or the closest one above it that has a line. */
  const lineOf = (entry: SiteEntry): string | null => {
    const seen = new Set<string>();
    let at: SiteEntry | undefined = entry;
    while (at && !lines.has(at.id) && !seen.has(at.id)) {
      seen.add(at.id);
      at = site.entries.get(at.parentId ?? '');
    }
    return at && lines.has(at.id) ? at.path : null;
  };
  const script = `${staticSiteSidebar}
showSidebar(${JSON.stringify(root)}, ${JSON.stringify(others)});
`;
  return { script, lineOf, hasLine: (id: string) => lines.has(id) };
};

const isInline = (site: Site, databaseId: string, viewId: string) =>
  site.databases
    .get(databaseId)
    ?.views.some(({ id, inline }) => id === viewId && inline) ?? false;

const createRenderer = (
  site: Site,
  /** Where each uploaded icon is in the export. Null when it is not. */
  icons: ReadonlyMap<string, string | null>
) => {
  const sidebar = buildSidebar(site);
  const isThere = (id: string) => site.entries.has(id);
  const person = (id: string) => {
    const name = site.people.get(id);
    if (name) site.namedPeople.add(id);
    return name ?? 'Unknown';
  };

  const link = (path: string) => (id: string) => {
    const entry = site.entries.get(id);
    return entry
      ? { href: siteHref(entry.path, path), name: entry.name, kind: entry.kind }
      : null;
  };
  const fileLink = (file: SiteFile, path: string): SiteFileLink => ({
    name: file.name,
    mimeType: file.mimeType,
    subtype: file.subtype,
    size: file.size,
    href: file.problem ? null : siteHref(file.path, path),
    problem: file.problem,
  });

  const databaseAt = (
    databaseId: string,
    path: string,
    viewId: string | null
  ): Iterable<string> | null => {
    const found = site.databases.get(databaseId);
    if (!found) return null;
    const references: SiteDatabaseReferences = {
      link: link(path),
      person,
      cover: (recordId, mode) => {
        const file = site.files.get(
          site.entries.get(recordId)?.covers[mode] ?? ''
        );
        return file ? fileLink(file, path) : null;
      },
    };
    // A view made for one place on a page is only a tab there.
    const elsewhere = new Set(
      found.views
        .filter(({ id, inline }) => inline && id !== viewId)
        .map(({ id }) => id)
    );
    const input = {
      views: found.selected.views.filter(({ id }) => !elsewhere.has(id)),
      initialViewId: viewId,
      nameField: found.nameField,
      records: found.records,
      rollupNotes: found.rollupNotes,
      references,
    };
    return { [Symbol.iterator]: () => renderDatabase(input) };
  };

  // A table can be far longer than the page around it. Its place is marked, and
  // it is drawn row by row when the page is written.
  const mark = randomUUID();
  const marks = new RegExp(`<!--${mark}:(\\d+)-->`);
  const placeDatabase = (
    tables: Iterable<string>[],
    ...[databaseId, path, viewId]: Parameters<typeof databaseAt>
  ): string | null => {
    const table = databaseAt(databaseId, path, viewId);
    return table && `<!--${mark}:${tables.push(table) - 1}-->`;
  };
  /** Can be gone through more than once, and is drawn anew each time. */
  const fillIn = (html: string, tables: Iterable<string>[]) => ({
    *[Symbol.iterator]() {
      // Every second part is the number in a mark.
      for (const [index, part] of html.split(marks).entries())
        if (index % 2) yield* tables[Number(part)]!;
        else yield part;
    },
  });

  const references = (
    path: string,
    tables: Iterable<string>[]
  ): SiteReferences => ({
    link: link(path),
    person,
    icon: (id) => {
      const file = icons.get(id);
      return file ? siteHref(file, path) : null;
    },
    file: (id) => {
      const file = site.files.get(id);
      return file ? fileLink(file, path) : null;
    },
    database: (id, viewId) => {
      const html = placeDatabase(tables, id, path, viewId);
      return (
        html &&
        tag(
          'p',
          { class: 'database-name' },
          escapeHtml(site.entries.get(id)?.name)
        ) + html
      );
    },
  });

  /**
   * The way back up. The sidebar adds the pages above, whose titles are only
   * in its own file, so that a new title does not change every page below it.
   */
  const renderTrail = (entry: SiteEntry): string => {
    const above: SiteEntry[] = [];
    const seen = new Set([entry.id]);
    let at = site.entries.get(entry.parentId ?? '');
    while (at && !seen.has(at.id) && !sidebar.hasLine(at.id)) {
      seen.add(at.id);
      above.unshift(at);
      at = site.entries.get(at.parentId ?? '');
    }
    return tag(
      'ol',
      { class: 'trail' },
      ...above.map((at) =>
        tag(
          'li',
          {},
          tag('a', { href: siteHref(at.path, entry.path) }, escapeHtml(at.name))
        )
      ),
      tag(
        'li',
        {},
        tag('a', { href: siteHref(CONTENTS, entry.path) }, 'Contents')
      )
    );
  };

  const renderFields = (entry: SiteEntry): string => {
    let fields: FieldAttributes[] = [];
    let record;
    let notes: ReadonlyMap<string, string> | undefined;
    if (site.rootRecord && entry.id === site.rootId)
      ({ fields, record, rollupNotes: notes } = site.rootRecord);
    else {
      const found = site.databases.get(entry.parentId ?? '');
      const shown = found?.selected.records.get(entry.id);
      record = found?.records.get(entry.id);
      notes = found?.rollupNotes;
      fields = Object.values(found?.fields ?? {})
        .filter(({ id }) => shown?.has(id))
        .sort((a, b) => compareString(a.index, b.index));
    }
    if (!record || !fields.length) return '';
    return (
      tag(
        'dl',
        { class: 'fields' },
        ...fields.map(
          (field) =>
            tag('dt', { title: notes?.get(field.id) }, escapeHtml(field.name)) +
            tag(
              'dd',
              {},
              renderValue(field, record, { link: link(entry.path), person })
                .html
            )
        )
      ) + tag('hr', { class: 'divider' })
    );
  };

  const renderPage = (
    entry: SiteEntry,
    body: Parameters<typeof renderDocument>[1]
  ): Iterable<string> => {
    const tables: Iterable<string>[] = [];
    const refer = references(entry.path, tables);
    const placed = new Set(Object.keys(body?.blocks ?? {}));
    // What the text does not place would otherwise have no way in.
    const others = [...entry.children]
      .filter((id) => isThere(id) && !placed.has(id))
      .flatMap((id) => refer.link(id) ?? []);
    if (entry.kind === 'folder')
      others.sort((a, b) =>
        a.name.localeCompare(b.name, undefined, { numeric: true })
      );
    const folderFiles =
      entry.kind === 'folder'
        ? [...entry.files].flatMap((id) => refer.file(id) ?? [])
        : [];
    const html = renderShell(
      entry.path,
      entry.name,
      renderTrail(entry) +
        tag('h1', { class: 'page-title' }, escapeHtml(entry.name)) +
        (entry.kind === 'record' ? renderFields(entry) : '') +
        (entry.kind === 'database'
          ? (placeDatabase(tables, entry.id, entry.path, null) ?? '')
          : '') +
        tag(
          'div',
          { class: 'document' },
          renderDocument(entry.id, body, refer),
          ...others.map(renderNodeLink),
          ...folderFiles.map((file) => renderFile(file))
        ) +
        (entry.id === site.rootId && listProblems(site).length
          ? tag(
              'p',
              { class: 'site-foot' },
              tag(
                'a',
                { href: PROBLEMS },
                'Some files could not be included in this export'
              )
            )
          : ''),
      sidebar.lineOf(entry)
    );
    return tables.length ? fillIn(html, tables) : [html];
  };

  const renderContents = (): string => {
    const drawn = new Set<string>();
    const branch = (id: string): string => {
      const entry = site.entries.get(id);
      if (!entry || drawn.has(id)) return '';
      drawn.add(id);
      // Pages kept inside rows are listed under their database.
      const rows = site.databases.get(id)?.selected.records.keys() ?? [];
      const below = [
        ...entry.children,
        ...[...rows].flatMap((row) => [
          ...(site.entries.get(row)?.children ?? []),
        ]),
      ]
        .map(branch)
        .join('');
      return tag(
        'li',
        {},
        tag(
          'a',
          { href: siteHref(entry.path, CONTENTS) },
          escapeHtml(entry.name)
        ),
        below && tag('ul', { class: 'contents' }, below)
      );
    };
    const main = branch(site.rootId);
    const shown = [...site.entries.values()]
      .filter(({ kind, followed }) => kind === 'database' && !followed)
      .map(({ id }) => branch(id))
      .join('');
    return renderShell(
      CONTENTS,
      'Contents',
      tag('h1', { class: 'page-title' }, 'Contents') +
        tag('ul', { class: 'contents' }, main) +
        (shown &&
          tag('h2', {}, 'Databases shown on these pages') +
            tag('ul', { class: 'contents' }, shown))
    );
  };

  const renderProblems = (): string =>
    renderShell(
      PROBLEMS,
      'Files that are not included',
      tag('h1', { class: 'page-title' }, 'Files that are not included') +
        tag(
          'ul',
          { class: 'contents' },
          ...[...site.files.values()]
            .filter(({ problem, omitted }) => problem && !omitted)
            .map((file) => {
              const page = site.entries.get(file.parentId)!;
              return tag(
                'li',
                {},
                tag(
                  'a',
                  { href: siteHref(page.path, PROBLEMS) },
                  escapeHtml(page.name)
                ),
                ` — ${escapeHtml(file.name)}: ${escapeHtml(file.problem)}`
              );
            })
        )
    );

  return {
    renderPage,
    renderContents,
    renderProblems,
    sidebar: sidebar.script,
  };
};

/** The files that should be in the export and are not. */
export const listProblems = (site: Site): StaticSiteProblem[] =>
  [...site.files.values()].flatMap((file) =>
    file.problem && !file.omitted
      ? [
          {
            pageId: file.parentId,
            page: site.entries.get(file.parentId)?.name ?? '',
            fileId: file.id,
            file: file.name,
            size: file.size,
            reason: file.problem,
          },
        ]
      : []
  );

type WriteOptions = {
  openFile: (
    file: NonNullable<SiteFile['stored']>
  ) => Promise<{ stream: Readable }>;
  /** Reads an uploaded icon, which is no file of a page. */
  openIcon: (id: string) => Promise<{ stream: Readable; type: string }>;
  loadBodies?: typeof readBodies;
  onProgress?: (progress: SiteProgress) => void;
  signal?: AbortSignal;
  /** Only writes what differs from this. */
  previous?: SiteList | null;
};

const sha256 = (content: string) =>
  createHash('sha256').update(content).digest('hex');

export const siteKeyOf = (rootId: string) => createSiteKey(rootId, 'site');

/** Attachments that the list has as they are now. They need not be read. */
export const findKnownFiles = (
  site: Site,
  previous: SiteList | null | undefined
): Map<string, SiteListFile & { path: string }> => {
  const bySource = new Map(
    Object.entries(previous?.files ?? {}).flatMap(([path, file]) =>
      file.source ? [[file.source, { ...file, path }] as const] : []
    )
  );
  return new Map(
    [...site.files.values()].flatMap((file) => {
      const known = file.stored && bySource.get(file.source);
      return known && known.size === file.size
        ? [[file.id, known] as const]
        : [];
    })
  );
};

const HOW_TO_UPDATE = `This archive holds only what changed since an earlier export. Unpacking it into
that export does not update it: pages that were deleted or hidden would stay.

In Tsuzunowa, open the page, choose Export page, and then "Update a folder".
Agents use the program that docs/agent-api-keys.md describes.

By hand: delete the files that update.json lists as "removed", rename those that
it lists as "renamed", and copy everything in "new" over the export.
`;

/**
 * Writes the whole export, or what differs from an earlier one. The files go
 * first: only when one has been read to its end is it certain that a page may
 * point to it.
 */
export const writeSite = async (
  site: Site,
  zip: ZipWriter,
  {
    openFile,
    openIcon,
    loadBodies = readBodies,
    onProgress,
    signal,
    previous,
  }: WriteOptions
): Promise<StaticSiteUpdate | null> => {
  const known = findKnownFiles(site, previous);
  const files = [...site.files.values()].filter(
    ({ id, stored }) => stored && !known.has(id)
  );
  const entries = [...site.entries.values()];
  const progress: SiteProgress = {
    pages: 0,
    totalPages: entries.length,
    files: 0,
    totalFiles: files.length,
    bytes: 0,
    totalBytes: files.reduce((sum, { size }) => sum + size, 0),
  };
  const report = () => onProgress?.({ ...progress });
  report();

  const top = previous ? SITE_UPDATE_ROOT : '';
  const written: Record<string, SiteListFile> = {};
  const renamed: { from: string; to: string }[] = [];
  const turns = createTurns();
  const addText = async (path: string, text: string | Iterable<string>) => {
    const pieces = typeof text === 'string' ? [text] : text;
    const hash = createHash('sha256');
    let size = 0;
    const count = (piece: string) => {
      hash.update(piece);
      size += Buffer.byteLength(piece);
      return piece;
    };
    if (previous) {
      // Whether it differs is only known at its end. It is made a second time
      // then, since a long table is not to be held as a whole.
      for await (const piece of inTurns(pieces, turns)) count(piece);
      written[path] = { size, sha256: hash.digest('hex') };
      if (previous.files[path]?.sha256 !== written[path].sha256)
        await zip.addText(top + path, pieces);
      return;
    }
    await zip.addText(
      top + path,
      (function* () {
        for (const piece of pieces) yield count(piece);
      })()
    );
    written[path] = { size, sha256: hash.digest('hex') };
  };

  for (const [id, { path: from, ...file }] of known) {
    const { path } = site.files.get(id)!;
    written[path] = file;
    if (from !== path) renamed.push({ from, to: path });
  }
  for (const file of files) {
    signal?.throwIfAborted();
    try {
      const { stream } = await openFile(file.stored!);
      const hash = createHash('sha256');
      const counted = async function* () {
        for await (const chunk of stream) {
          signal?.throwIfAborted();
          hash.update(chunk as Uint8Array);
          progress.bytes += chunk.length;
          report();
          yield chunk as Uint8Array;
        }
      };
      const { size, error } = await zip.addStream(
        top + file.path,
        counted(),
        file.size
      );
      if (error) throw new UnreadableFileError(error);
      if (size !== file.size)
        file.problem = 'Its content on the server is not complete';
      else
        written[file.path] = {
          size,
          sha256: hash.digest('hex'),
          source: file.source,
        };
    } catch (error) {
      signal?.throwIfAborted();
      // A failure to write is the end of the export, and one to read is not.
      if (error instanceof ZipOutputError) throw error;
      logger.warn({ err: error, fileId: file.id }, 'Could not export a file');
      file.problem = 'It could not be read from the server';
    }
    progress.files++;
    report();
  }

  const icons = new Map<string, string | null>();
  const addIcon = async (id: string) => {
    if (icons.has(id)) return;
    icons.set(id, null);
    try {
      const { stream, type } = await openIcon(id);
      const extension = type === 'image/png' ? 'png' : 'jpeg';
      const path = `files/${createSiteKey(site.rootId, id)}-icon.${extension}`;
      const chunks: Uint8Array[] = [];
      for await (const chunk of stream) chunks.push(chunk as Uint8Array);
      // It is small, as every uploaded icon was made to be.
      const data = Buffer.concat(chunks);
      const hash = createHash('sha256').update(data).digest('hex');
      if (previous?.files[path]?.sha256 !== hash) {
        const { error } = await zip.addStream(
          top + path,
          Readable.from([data]),
          data.length
        );
        if (error) throw new UnreadableFileError(error);
      }
      written[path] = { size: data.length, sha256: hash };
      icons.set(id, path);
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof ZipOutputError) throw error;
      logger.warn({ err: error, iconId: id }, 'Could not export an icon');
    }
  };

  const renderer = createRenderer(site, icons);
  for (let start = 0; start < entries.length; start += BODY_BATCH) {
    signal?.throwIfAborted();
    const part = entries.slice(start, start + BODY_BATCH);
    const bodies = await loadBodies(
      site.workspaceId,
      part.map(({ id }) => id)
    );
    // As with the files, a page only points to an icon that was written.
    for (const body of bodies.values())
      for (const { type, attrs } of Object.values(body?.blocks ?? {})) {
        const icon =
          type === 'blockquote' &&
          attrs?.container === true &&
          readContainerImage(attrs.icon);
        if (icon) await addIcon(icon);
      }
    for (const entry of part) {
      await addText(
        entry.path,
        renderer.renderPage(entry, bodies.get(entry.id) ?? null)
      );
      progress.pages++;
    }
    report();
  }
  await addText(CONTENTS, renderer.renderContents());
  if (listProblems(site).length)
    await addText(PROBLEMS, renderer.renderProblems());
  await addText('assets/site.css', staticSiteStyle);
  await addText('assets/site.js', staticSiteScript);
  await addText('assets/sidebar.js', renderer.sidebar);

  const list = createSiteList(siteKeyOf(site.rootId), written, sha256);
  await zip.addText(top + SITE_LIST, JSON.stringify(list, null, 1));
  if (!previous) {
    await zip.end();
    return null;
  }
  const removed = Object.keys(previous.files).filter((path) => !written[path]);
  await zip.addText(
    'update.json',
    JSON.stringify({ removed, renamed }, null, 1)
  );
  await zip.addText('README.txt', HOW_TO_UPDATE);
  await zip.end();
  const paths = Object.keys(written);
  const newNames = new Set(renamed.map(({ to }) => to));
  const added = paths.filter(
    (path) => !previous.files[path] && !newNames.has(path)
  ).length;
  const changed = paths.filter(
    (path) =>
      previous.files[path] &&
      previous.files[path].sha256 !== written[path]!.sha256
  ).length;
  return {
    added,
    changed,
    renamed: renamed.length,
    // The old name of a renamed one goes, and the file does not.
    removed: removed.length - renamed.length,
    unchanged: paths.length - added - changed - renamed.length,
  };
};

class UnreadableFileError extends Error {
  constructor(cause: unknown) {
    super('The file could not be read.', { cause });
  }
}

/** What the output throws when it cannot take any more. */
export class ZipOutputError extends Error {}
