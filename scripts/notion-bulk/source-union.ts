import { createHash } from 'node:crypto';
import { basename } from 'node:path';

import { JSDOM } from 'jsdom';

import { documentText, sha256, type ArchiveFile } from './archive';
import type { NotionParent } from './plan';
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
import { readCollections } from '../../packages/ui/src/lib/notion-import-rows';

const hash = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sourceId = (path: string) => notionId(stem(path).replace(/_all$/i, ''));

export type SourceUnion = {
  aliases: Map<string, string>;
  held: Set<string>;
  conflicts: SourceConflict[];
  representatives: string[];
};

/** A relative reference may not escape into another source's namespace. */
export function sameArchiveSource(
  archive: ReadonlyMap<string, ArchiveFile>,
  source: string,
  target: string
) {
  const origin = archive.get(source)?.origin;
  const other = archive.get(target)?.origin;
  return origin ? other?.source === origin.source : !other;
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
      if (!/\.(?:html?|md)$/i.test(path)) continue;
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
    const knownParents = new Map<string, { id: string; database: boolean }>();
    for (const [path] of archive) {
      if (attachments.has(path)) continue;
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
    for (const [key, paths] of groups) {
      const [format, id] = key.split(':') as [
        SourceCandidate['format'],
        string,
      ];
      for (const path of paths) {
        const parentClaims: string[] = [],
          ownerClaims: string[] = [];
        const folder = knownParents.get(dir(path).slice(0, -1));
        if (folder && (folder.database || !metadata.get(path)?.row))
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
            references = hash(refs.sort());
          }
        }
        candidates.push({
          id,
          format,
          kind:
            format === 'csv'
              ? 'database'
              : metadata.get(path)?.row
                ? 'record'
                : metadata.get(path)?.database || csvIds.has(id)
                  ? 'database'
                  : 'page',
          path,
          content,
          references,
          parents: parentClaims,
          owners: ownerClaims,
        });
      }
    }
    return unifyNotionSources(candidates);
  } finally {
    dom.window.close();
  }
}
