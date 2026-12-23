import { createHash } from 'node:crypto';
import { basename } from 'node:path';

import { JSDOM } from 'jsdom';

import { documentText, sha256, type ArchiveFile } from './archive';
import type { NotionParent } from './plan';
import { isExportAttachment } from './split-export';
import {
  unifyNotionSources,
  type SourceCandidate,
  type SourceConflict,
} from '../../packages/notion-migration/src/source-union.mjs';
import {
  cleanName,
  dir,
  isNotionDecoration,
  localPath,
  notionId,
  parseNotionCsv,
  parseNotionDocument,
  scanNotionAttachments,
  stem,
} from '../../packages/ui/src/lib/notion-import-html';
import {
  linkedNotionId,
  readCollections,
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

/** Compare the representation that the importer actually parses. Relative
 * page links use exact source IDs, media use names + bytes, and ID-less
 * documents keep their source context instead of being guessed equivalent. */
export async function buildSourceUnion(
  archive: ReadonlyMap<string, ArchiveFile>,
  parents?: ReadonlyMap<string, NotionParent>
): Promise<SourceUnion> {
  const dom = new JSDOM('');
  const document = dom.window.document;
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
      for (const target of scanNotionAttachments(document, path, text))
        if (sameArchiveSource(archive, path, target)) attachments.add(target);
      const parsed = parseNotionDocument(document, path, text);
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
    // A local visible-view CSV wins over its technical _all sibling.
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
    const candidates: SourceCandidate[] = [];
    const roots = new Map<string, 'page' | 'database'>();
    // Only explicit row-ID references establish ownership across archives.
    // Titles and a matching filename without a source ID are never evidence.
    const declaredOwners = new Map<string, Set<string>>();
    for (const [path, entry] of archive) {
      const owner =
        /\.csv$/i.test(path) && !attachments.has(path) && !shadowed.has(path)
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
            content = hash({
              title: cleanName(path.replace(/_all(?=\.csv$)/i, '')),
              rows: parseNotionCsv(await documentText(archive.get(path)!)),
            });
            references = hash([]);
          } else {
            const parsed = parseNotionDocument(
              document,
              path,
              await documentText(archive.get(path)!)
            );
            const fragment = parsed.fragment;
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
                const local = localPath(path, href);
                if (!local) continue; // No network fetch: external URLs remain literal.
                const target = sameArchiveSource(archive, path, local)
                  ? archive.get(local)
                  : undefined;
                const own =
                  target &&
                  !attachments.has(local) &&
                  /\.(html?|md|csv)$/i.test(local)
                    ? sourceId(local)
                    : undefined;
                if (own) node.setAttribute(attr, 'notion-source:' + own);
                else if (
                  (target && !/\.(html?|md|csv)$/i.test(local)) ||
                  (target && attachments.has(local))
                ) {
                  const token = 'media:' + basename(local);
                  node.setAttribute(attr, token);
                  refs.push(token + ':' + (await bytes(local)));
                } else if (target) {
                  // Equal names/bytes do not identify two ID-less source pages.
                  node.setAttribute(attr, 'unproven-source:' + local);
                } else refs.push('missing:' + href);
              }
            }
            const container = document.createElement('div');
            container.append(fragment);
            content = hash({
              title: parsed.title,
              row: parsed.row,
              properties: [...parsed.properties].sort(([a], [b]) =>
                a.localeCompare(b)
              ),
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
    const decision = unifyNotionSources(candidates);
    for (const [path, main] of shadowed) {
      if (decision.held.has(main)) decision.held.add(path);
      else decision.aliases.set(path, decision.aliases.get(main) ?? main);
    }
    const heldIds = new Set(decision.conflicts.map(({ id }) => id));
    return {
      ...decision,
      attachments,
      roots: [...roots]
        .filter(([id]) => !heldIds.has(id))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([id, kind]) => ({ id, kind })),
    };
  } finally {
    dom.window.close();
  }
}
