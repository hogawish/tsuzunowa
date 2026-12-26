import { createHash } from 'node:crypto';
import { basename } from 'node:path';

import { JSDOM } from 'jsdom';

import { documentText, sha256, type ArchiveFile } from './archive';
import type { NotionParent } from './plan';
import { foldVerifiedHomeEmbeds } from './source-embeds';
import { resolveNotionRowId } from './source-row-id';
import {
  comparableCell,
  mergeTables,
  type MergedTable,
  type TableVersion,
} from './source-tables';
import { isExportAttachment } from './split-export';
import {
  unifyNotionSources,
  type SourceCandidate,
  type SourceConflict,
  type SourceVersion,
} from '../../packages/notion-migration/src/source-union.mjs';
import {
  cleanName,
  dir,
  isNotionDecoration,
  localPath,
  notionId,
  notionTemplate,
  parseNotionCsv,
  parseNotionDocument,
  scanNotionAttachments,
  stem,
  type NotionRowProperty,
} from '../../packages/ui/src/lib/notion-import-html';
import {
  linkedNotionId,
  readCollections,
  wholeNotionTable,
} from '../../packages/ui/src/lib/notion-import-rows';

const hash = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sourceId = (path: string) => notionId(stem(path).replace(/_all$/i, ''));

export type SourceUnion = {
  attachments: Set<string>;
  aliases: Map<string, string>;
  held: Set<string>;
  conflicts: SourceConflict[];
  representatives: string[];
  versions: SourceVersion[];
  /** The joined rows of a database exported more than once. */
  tables: Map<string, MergedTable & { name: string }>;
  /** Row properties that only the other copies of a page show. */
  properties: Map<string, Map<string, NotionRowProperty | null>>;
  roots: { id: string; kind: 'page' | 'database' }[];
};

/** The ZIPs of one split export are a single source of relative paths. */
export const archiveNamespace = (origin: NonNullable<ArchiveFile['origin']>) =>
  origin.group ?? origin.source;

/** A relative reference may not escape into another source's namespace. */
export function sameArchiveSource(
  archive: ReadonlyMap<string, ArchiveFile>,
  source: string,
  target: string
) {
  const origin = archive.get(source)?.origin;
  const other = archive.get(target)?.origin;
  if (!origin || !other) return !origin && !other;
  return archiveNamespace(origin) === archiveNamespace(other);
}

/** Compare the representation that the importer actually parses. Page links
 * use exact source IDs, media use their bytes, and ID-less documents keep
 * their source context instead of being guessed equivalent. Embedded structure and every property remain part of the comparison; absent data is not proof of equality. */
export async function buildSourceUnion(
  archive: ReadonlyMap<string, ArchiveFile>,
  parents?: ReadonlyMap<string, NotionParent>,
  /** SHA-256 of the ZIPs to take a page from when its copies differ. */
  preferred: readonly string[] = []
): Promise<SourceUnion> {
  const dom = new JSDOM('');
  const document = dom.window.document;
  // Any part of a split export stands for the whole of it.
  const ranks = new Map<string, number>();
  for (const { origin } of preferred.length ? archive.values() : []) {
    const rank = origin ? preferred.indexOf(origin.source) : -1;
    if (rank < 0) continue;
    const source = archiveNamespace(origin!);
    ranks.set(source, Math.min(rank, ranks.get(source) ?? rank));
  }
  const prefer = [...ranks]
    .sort(([, a], [, b]) => a - b)
    .map(([source]) => source);
  try {
    const attachments = new Set<string>();
    const metadata = new Map<
      string,
      { title: string; row: boolean; database: boolean }
    >();
    for (const [path, entry] of archive) {
      if (!/\.(?:html?|md|csv)$/i.test(path)) continue;
      if (isExportAttachment(path)) {
        attachments.add(path);
        continue;
      }
      if (/\.csv$/i.test(path)) continue;
      const text = await documentText(entry);
      const source = notionTemplate(document, path, text);
      for (const target of scanNotionAttachments(document, path, source))
        if (sameArchiveSource(archive, path, target)) attachments.add(target);
      const parsed = parseNotionDocument(document, path, source);
      metadata.set(path, {
        title: parsed.title,
        row: parsed.row,
        database: readCollections(parsed.fragment, path).some(
          (table) =>
            table.standalone &&
            !!table.ownerId &&
            table.ownerId === sourceId(path)
        ),
      });
    }
    const groups = new Map<string, string[]>();
    // Match the legacy selection inside each source before comparing sources.
    // A local visible-view CSV stands for its _all sibling, whose further rows
    // are added to it.
    const shadowed = new Map<string, string>();
    for (const [path] of archive) {
      if (!/_all\.csv$/i.test(path) || attachments.has(path)) continue;
      const main = path.replace(/_all\.csv$/i, '.csv');
      if (
        archive.has(main) &&
        !attachments.has(main) &&
        sameArchiveSource(archive, path, main)
      )
        shadowed.set(path, main);
    }
    const knownParents = new Map<string, { id: string; database: boolean }>();
    for (const [path] of archive) {
      if (attachments.has(path) || shadowed.has(path)) continue;
      const format = /\.csv$/i.test(path)
        ? 'csv'
        : /\.(html?|md)$/i.test(path)
          ? 'document'
          : null;
      if (!format) continue;
      const id = sourceId(path);
      if (id) {
        const key = format + ':' + id;
        const group = groups.get(key) ?? [];
        group.push(path);
        groups.set(key, group);
      }
      const own = id ?? 'unproven:' + path;
      const value = {
        id: own,
        database: format === 'csv' || !!metadata.get(path)?.database,
      };
      // A CSV and its HTML companion describe the same owner.
      const full = stem(path).replace(/_all$/i, '');
      const old = knownParents.get(full);
      knownParents.set(full, {
        ...value,
        database: value.database || !!old?.database,
      });
    }
    const digests = new Map<string, Promise<string>>();
    const bytes = (path: string) => {
      let promise = digests.get(path);
      if (!promise) {
        promise = archive
          .get(path)!
          .stream()
          .then((stream) => sha256(stream));
        digests.set(path, promise);
      }
      return promise;
    };
    const csvIds = new Set(
      [...groups.keys()]
        .filter((key) => key.startsWith('csv:'))
        .map((key) => key.slice(4))
    );
    const sourceOf = (path: string) => {
      const origin = archive.get(path)?.origin;
      return origin && archiveNamespace(origin);
    };
    const weights = new Map<string | undefined, number>();
    // The titles of the pages in each source, by page ID.
    const titles = new Map<string | undefined, Map<string, string>>();
    for (const [key, paths] of groups)
      for (const path of paths) {
        const source = sourceOf(path);
        weights.set(source, (weights.get(source) ?? 0) + 1);
        const title = metadata.get(path)?.title;
        if (!title) continue;
        const known = titles.get(source) ?? new Map<string, string>();
        titles.set(source, known.set(key.split(':')[1]!, title));
      }
    /** The titles pages have in one source, by their title in another. */
    const renamed = (from?: string, to?: string) => {
      const result = new Map<string, string>();
      const repeated = new Set<string>();
      for (const [id, title] of titles.get(from) ?? []) {
        const other = titles.get(to)?.get(id);
        const key = comparableCell(title);
        if (!other || comparableCell(other) === key) continue;
        if (result.has(key)) repeated.add(key);
        result.set(key, other);
      }
      repeated.forEach((key) => result.delete(key));
      return result;
    };
    const tables: SourceUnion['tables'] = new Map();
    const wholeOf = new Map([...shadowed].map(([all, main]) => [main, all]));
    // Row titles and columns of the tables that could not be joined.
    const rowTitles = new Map<string, string[]>();
    const headings = new Map<string, string[]>();
    const properties = new Map<string, Map<string, NotionRowProperty | null>>();
    const candidates: SourceCandidate[] = [];
    const verifiedEmbedCsv = new Map<string, Promise<string[][]>>();
    const roots = new Map<string, 'page' | 'database'>();
    // Only explicit row-ID references establish ownership across archives.
    // Titles and a matching filename without a source ID are never evidence.
    const declaredOwners = new Map<string, Set<string>>();
    for (const [path, entry] of archive) {
      const owner =
        /\.csv$/i.test(path) && !attachments.has(path)
          ? sourceId(path)
          : undefined;
      if (!owner) continue;
      const rows = parseNotionCsv(await documentText(entry));
      const header = rows[0] ?? [];
      const column = header.indexOf('Body page');
      if (column < 0 || header.lastIndexOf('Body page') !== column) continue;
      for (const row of rows.slice(1)) {
        const reference = row[column];
        if (!reference) continue;
        const local = localPath(path, reference);
        const id =
          (local ? sourceId(local) : undefined) ?? linkedNotionId(reference);
        if (!id) continue;
        const claims = declaredOwners.get(id) ?? new Set<string>();
        claims.add('database:' + owner);
        declaredOwners.set(id, claims);
      }
    }
    for (const [key, paths] of groups) {
      const [format, id] = key.split(':') as [
        SourceCandidate['format'],
        string,
      ];
      let table: MergedTable | undefined;
      if (format === 'csv' && paths.length > 1) {
        const versions: (TableVersion & { path: string })[] = [];
        for (const path of [
          ...paths,
          ...[...shadowed].flatMap(([all, main]) =>
            paths.includes(main) ? [all] : []
          ),
        ]) {
          const rows = parseNotionCsv(await documentText(archive.get(path)!));
          const identityColumns = [
            0,
            ...(rows[0] ?? []).flatMap((name, index) =>
              name === 'Body page' ? [index] : []
            ),
          ];
          versions.push({
            path,
            whole: /_all\.csv$/i.test(path),
            modified: archive.get(path)!.modified,
            weight: weights.get(sourceOf(path)) ?? 0,
            rows,
            rowIds: rows.slice(1).map((row) => {
              const ids = identityColumns.flatMap((index) => {
                const id = resolveNotionRowId(
                  row[index] ?? '',
                  path,
                  archive,
                  sourceOf
                );
                return id ? [id] : [];
              });
              return new Set(ids).size === 1 ? ids[0] : undefined;
            }),
          });
        }
        const rowsOf = (path?: string) =>
          versions.find((version) => version.path === path)?.rows;
        const wholeRows = (path: string) =>
          wholeNotionTable(rowsOf(path)!, rowsOf(wholeOf.get(path)));
        table = mergeTables(versions, (from, to) =>
          renamed(
            sourceOf((from as (typeof versions)[number]).path),
            sourceOf((to as (typeof versions)[number]).path)
          )
        );
        // visible + technical _all is one source's selection, not two
        // revisions. Equal source sets retain the legacy visible selection.
        const technical = versions.filter((version) =>
          shadowed.has(version.path)
        );
        if (technical.length) {
          const bundles = new Map<string | undefined, typeof versions>();
          for (const version of versions) {
            const source = sourceOf(version.path);
            bundles.set(source, [...(bundles.get(source) ?? []), version]);
          }
          const signatures: string[] = [];
          for (const [source, bundle] of bundles) {
            const all = bundle.find((version) => shadowed.has(version.path));
            const visible =
              all &&
              bundle.find((version) => version.path === shadowed.get(all.path));
            if (!source || bundle.length !== 2 || !all || !visible) break;
            const safe = bundle.every((version) => {
              const [header, ...rows] = version.rows;
              return (
                !!header?.length &&
                new Set(header).size === header.length &&
                header.every(Boolean) &&
                rows.every((row) => row.length === header.length)
              );
            });
            if (!safe) break;
            const set = [];
            let invalid = false;
            for (const version of [visible, all]) {
              const references: string[] = [];
              for (const row of version.rows.slice(1))
                for (const value of row) {
                  const wrapped = [...value.matchAll(/\(([^()\n]+)\)/g)].map(
                    (match) => match[1]!
                  );
                  for (const target of (wrapped.length
                    ? wrapped
                    : value.split(',')
                  ).map((value) => value.trim())) {
                    // Ordinary URLs and scalar punctuation are literal cells;
                    // only a relative file-looking reference requires I/O.
                    if (
                      /^[a-z][a-z\d+.-]*:|^\/\//i.test(target) ||
                      /^[+-]?\d+(?:\.\d+)?$/.test(target) ||
                      (!/\.[a-z\d]{1,8}$/i.test(target.split(/[?#]/)[0]!) &&
                        !/\.[a-z\d]{1,8}$/i.test(target))
                    )
                      continue;
                    let local = localPath(version.path, target);
                    if (target.includes('#')) {
                      const whole = localPath(
                        version.path,
                        target.replaceAll('#', '%23')
                      );
                      if (
                        whole &&
                        local &&
                        whole !== local &&
                        archive.has(whole) &&
                        archive.has(local)
                      ) {
                        invalid = true;
                        break;
                      }
                      if (whole && archive.has(whole)) local = whole;
                    }
                    if (!local) {
                      invalid = true;
                      break;
                    }
                    if (
                      archive.has(local) &&
                      !sameArchiveSource(archive, version.path, local)
                    ) {
                      invalid = true;
                      break;
                    }
                    references.push(
                      archive.has(local)
                        ? 'bytes:' + (await bytes(local))
                        : 'missing'
                    );
                  }
                }
              set.push({
                name: cleanName(version.path.replace(/_all(?=\.csv$)/i, '')),
                role: shadowed.has(version.path) ? 'all' : 'visible',
                rows: version.rows,
                references,
              });
            }
            if (invalid) break;
            signatures.push(JSON.stringify(set));
          }
          if (
            bundles.size > 1 &&
            signatures.length === bundles.size &&
            new Set(signatures).size === 1
          ) {
            table = {
              rows: wholeRows(paths[0]!).map((row) => [...row]),
              undecided: false,
              columns: [],
              changed: 0,
              added: 0,
              unplaced: 0,
            };
          } else table.undecided = true;
        }
        const names = new Set(
          paths.map((path) => cleanName(path.replace(/_all(?=\.csv$)/i, '')))
        );
        if (names.size !== 1) table.undecided = true;
        const named = [...paths].sort()[0]!;
        const name = cleanName(named.replace(/_all(?=\.csv$)/i, ''));
        if (!table.undecided)
          for (const path of paths) tables.set(path, { ...table, name });
        else if (prefer.length)
          for (const path of paths) {
            const rows = wholeRows(path);
            rowTitles.set(
              path,
              rows.slice(1).map((row) => comparableCell(row[0]))
            );
            headings.set(
              path,
              (rows[0] ?? []).map((name) => name.trim().normalize('NFC'))
            );
          }
      }
      const documents = new Map<
        string,
        ReturnType<typeof parseNotionDocument>
      >();
      if (format === 'document' && paths.length > 1)
        for (const path of paths)
          documents.set(
            path,
            parseNotionDocument(
              document,
              path,
              await documentText(archive.get(path)!)
            )
          );
      const listed = new Map<string, NotionRowProperty | null>();
      const rank = (path: string) => {
        const index = prefer.indexOf(sourceOf(path) ?? '');
        return index < 0 ? prefer.length : index;
      };
      for (const [, { properties }] of [...documents].sort(
        ([a], [b]) => rank(a) - rank(b)
      ))
        for (const [name, property] of properties)
          if (!listed.has(name)) listed.set(name, property);
      if (listed.size) for (const path of paths) properties.set(path, listed);
      for (const path of paths) {
        const parentClaims: string[] = [],
          ownerClaims =
            format === 'document' ? [...(declaredOwners.get(id) ?? [])] : [];
        const folder = knownParents.get(dir(path).slice(0, -1));
        const localHierarchy =
          !!folder &&
          !folder.id.startsWith('unproven:') &&
          (folder.database ||
            (!metadata.get(path)?.row && !ownerClaims.length));
        if (
          folder &&
          (folder.database || (!metadata.get(path)?.row && !ownerClaims.length))
        )
          (folder.database ? ownerClaims : parentClaims).push(
            (folder.database ? 'database:' : 'page:') + folder.id
          );
        const harvested = parents?.get(id);
        if (harvested) {
          if (harvested.parent === null) parentClaims.push('workspace');
          else
            (harvested.kind === 'database' ? ownerClaims : parentClaims).push(
              harvested.kind + ':' + harvested.parent
            );
        }
        let content = 'unique',
          references = 'unique';
        if (paths.length > 1) {
          if (format === 'csv') {
            content = table!.undecided ? hash(path) : 'joined';
            references = hash([]);
          } else {
            const parsed = documents.get(path)!;
            const fragment = parsed.fragment;
            // Preserve the whole embedded structure in the fingerprint. A
            // block ID alone proves neither target, settings nor row content.
            await foldVerifiedHomeEmbeds(
              fragment,
              path,
              paths,
              archive,
              sourceOf,
              groups,
              verifiedEmbedCsv
            );
            fragment.querySelectorAll('img').forEach((image) => {
              if (isNotionDecoration(image)) image.remove();
            });
            const refs: string[] = [];
            for (const node of fragment.querySelectorAll(
              '[href],[src],[data]'
            )) {
              for (const attr of ['href', 'src', 'data']) {
                const href = node.getAttribute(attr);
                if (!href) continue;
                // No network fetch: external URLs remain literal, but an
                // address of a Notion page names the page a file may hold.
                if (
                  /^https:\/\/app\.notion\.com(?:undefined)?\/?$/.test(href)
                ) {
                  // What an export leaves of an address it could not write.
                  node.setAttribute(attr, '');
                  continue;
                }
                const linked = linkedNotionId(href);
                if (linked) {
                  node.setAttribute(attr, 'notion-source:' + linked);
                  continue;
                }
                let local = localPath(path, href);
                // Notion leaves a # in a folder's name as it is.
                if (href.includes('#') && !(local && archive.has(local))) {
                  const whole = localPath(path, href.replaceAll('#', '%23'));
                  if (whole && archive.has(whole)) local = whole;
                }
                if (!local) continue;
                const target = sameArchiveSource(archive, path, local)
                  ? archive.get(local)
                  : undefined;
                const own =
                  !attachments.has(local) && /\.(html?|md|csv)$/i.test(local)
                    ? sourceId(local)
                    : undefined;
                if (own) node.setAttribute(attr, 'notion-source:' + own);
                else if (
                  (target && !/\.(html?|md|csv)$/i.test(local)) ||
                  (target && attachments.has(local))
                ) {
                  // The same file has another name in another export.
                  node.setAttribute(attr, 'media');
                  refs.push(await bytes(local));
                } else if (target) {
                  // Equal names/bytes do not identify two ID-less source pages.
                  node.setAttribute(attr, 'unproven-source:' + local);
                } else {
                  node.setAttribute(attr, 'missing');
                  refs.push('missing:' + basename(local));
                }
              }
            }
            for (const node of fragment.querySelectorAll('*'))
              for (const { name } of [...node.attributes])
                if (name.startsWith('data-notion-')) node.removeAttribute(name);
            const container = document.createElement('div');
            container.append(fragment);
            content = hash({
              title: parsed.title,
              // The links of a relation carry the paths of their own export.
              properties: [...parsed.properties]
                .map(
                  ([name, property]) =>
                    [
                      name,
                      property && { ...property, relations: undefined },
                    ] as const
                )
                .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
              body: container.innerHTML,
            });
            // Retain DOM/attribute traversal order: sorting hashes could hide
            // different same-named images swapped between two body positions.
            references = hash(refs);
          }
        }
        candidates.push({
          id,
          format,
          kind:
            format === 'csv'
              ? 'database'
              : metadata.get(path)?.row || ownerClaims.length > 0
                ? 'record'
                : metadata.get(path)?.database || csvIds.has(id)
                  ? 'database'
                  : 'page',
          path,
          content,
          references,
          parents: parentClaims,
          owners: ownerClaims,
          localHierarchy,
          source: sourceOf(path),
          modified: archive.get(path)!.modified,
          weight: weights.get(sourceOf(path)),
        });
        if (!folder || folder.id.startsWith('unproven:')) {
          const kind =
            format === 'csv' || csvIds.has(id) || metadata.get(path)?.database
              ? 'database'
              : 'page';
          if (!roots.has(id) || kind === 'database') roots.set(id, kind);
        }
      }
    }
    const decision = unifyNotionSources(candidates, { prefer });
    for (const version of decision.versions) {
      const used = rowTitles.get(version.path);
      if (!used) continue;
      const count = (titles: readonly string[]) => {
        const counts = new Map<string, number>();
        for (const title of titles)
          counts.set(title, (counts.get(title) ?? 0) + 1);
        return counts;
      };
      // The most rows any one copy has under a title.
      const most = new Map<string, number>();
      const columns = new Set<string>();
      for (const path of version.unused) {
        for (const [title, rows] of count(rowTitles.get(path) ?? []))
          most.set(title, Math.max(rows, most.get(title) ?? 0));
        for (const name of headings.get(path) ?? [])
          if (name && !headings.get(version.path)!.includes(name))
            columns.add(name);
      }
      if (columns.size) version.unusedColumns = [...columns];
      const known = count(used);
      let missing = 0;
      for (const [title, rows] of most)
        missing += Math.max(0, rows - (known.get(title) ?? 0));
      if (missing) version.unusedRows = missing;
    }
    for (const [path, main] of shadowed) {
      if (decision.held.has(main)) decision.held.add(path);
      else decision.aliases.set(path, decision.aliases.get(main) ?? main);
    }
    const heldIds = new Set(decision.conflicts.map(({ id }) => id));
    return {
      ...decision,
      attachments,
      tables,
      properties,
      roots: [...roots]
        .filter(([id]) => !heldIds.has(id))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([id, kind]) => ({ id, kind })),
    };
  } finally {
    dom.window.close();
  }
}
