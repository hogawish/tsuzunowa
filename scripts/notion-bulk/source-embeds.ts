import { documentText, type ArchiveFile } from './archive';
import { readDatabaseEmbeds } from '../../packages/ui/src/lib/notion-import-embeds';
import {
  cleanName,
  notionId,
  parseNotionCsv,
} from '../../packages/ui/src/lib/notion-import-html';

const only = (node: Element, tags: string[]) =>
  Array.from(node.childNodes).every((child) =>
    child.nodeType === 1
      ? tags.includes((child as Element).tagName)
      : !child.textContent?.trim()
  );
const plain = (node: Element) => !node.children.length;
const rowId = (value: string) => {
  const target = value.match(/\(([^()]+)\)$/)?.[1];
  if (!target) return;
  try {
    return notionId(
      decodeURIComponent(target.split(/[?#]/)[0]!).replace(/\.(html?|md)$/i, '')
    );
  } catch {
    return;
  }
};

/** A deliberately narrow representation equivalence. Every peer export must
 * carry the same complete CSV, including explicit row IDs. No missing values,
 * settings, relative media, title matching or unknown subtrees are inferred. */
export async function foldVerifiedHomeEmbeds(
  fragment: DocumentFragment,
  source: string,
  peers: readonly string[],
  archive: ReadonlyMap<string, ArchiveFile>,
  sourceKey: (path: string) => string | undefined,
  sourceGroups: ReadonlyMap<string, string[]>,
  parsedCsv: Map<string, Promise<string[][]>>
) {
  for (const block of Array.from(
    fragment.querySelectorAll('div.collection-content[id]')
  )) {
    if (!fragment.contains(block)) continue;
    const id = notionId(block.id);
    if (!id) continue;
    if (
      [block, ...Array.from(block.querySelectorAll('*'))].some((node) =>
        Array.from(node.attributes).some(
          (attr) => !['id', 'class', 'dir', 'href'].includes(attr.name)
        )
      )
    )
      continue;
    const csvs = sourceGroups.get('csv:' + id) ?? [];
    const namespaces = new Set(peers.map(sourceKey));
    if (
      [...namespaces].some(
        (key) => !csvs.some((path) => sourceKey(path) === key)
      )
    )
      continue;
    const proofs = [];
    for (const path of csvs.filter((path) => namespaces.has(sourceKey(path)))) {
      let loaded = parsedCsv.get(path);
      if (!loaded) {
        loaded = documentText(archive.get(path)!).then(parseNotionCsv);
        parsedCsv.set(path, loaded);
      }
      const [header, ...rows] = await loaded;
      if (!header) continue;
      const body = header.indexOf('Body page');
      const columns = header.filter((_, index) => index !== body);
      if (
        body < 1 ||
        new Set(header).size !== header.length ||
        header.some((x) => !x) ||
        rows.some(
          (row) => row.length !== header.length || !rowId(row[body] ?? '')
        )
      )
        continue;
      const ids = rows.map((row) => rowId(row[body]!)!);
      if (new Set(ids).size !== ids.length) continue;
      proofs.push({
        name: cleanName(path.replace(/_all(?=\.csv$)/i, '')),
        columns,
        rows: rows.map((row, index) => ({
          id: ids[index]!,
          values: row.filter((_, i) => i !== body),
        })),
      });
    }
    if (
      proofs.length !==
        csvs.filter((path) => namespaces.has(sourceKey(path))).length ||
      !proofs.length
    )
      continue;
    if (
      proofs.some(
        (proof) => JSON.stringify(proof) !== JSON.stringify(proofs[0])
      )
    )
      continue;
    const proof = proofs[0]!;
    const copy = block.ownerDocument.createDocumentFragment();
    copy.append(block.cloneNode(true));
    const [reference] = readDatabaseEmbeds(copy, source);
    let verified =
      reference?.home &&
      !reference.unread &&
      !reference.filters.length &&
      !reference.sorts.length &&
      reference.databaseId === id &&
      reference.name === proof.name;
    if (!verified) {
      const title = block.querySelector(':scope > h4.collection-title'),
        wrapper = block.querySelector(
          ':scope > div.collection-content-wrapper'
        );
      const table = wrapper?.querySelector(':scope > table.collection-content');
      if (
        !title ||
        !plain(title) ||
        title.textContent?.trim() !== proof.name ||
        !wrapper ||
        !table ||
        block.children.length !== 2 ||
        !only(block, ['H4', 'DIV']) ||
        !only(wrapper, ['TABLE']) ||
        wrapper.children.length !== 1 ||
        !only(table, ['THEAD', 'TBODY', 'TR'])
      )
        continue;
      if (
        Array.from(table.querySelectorAll('thead,tbody')).some(
          (n) => !only(n, ['TR'])
        )
      )
        continue;
      const rows = Array.from((table as HTMLTableElement).rows);
      if (
        rows.some(
          (row) =>
            !only(row, ['TH', 'TD']) ||
            Array.from(row.cells).some(
              (cell) => !plain(cell) || cell.colSpan !== 1 || cell.rowSpan !== 1
            )
        )
      )
        continue;
      const [header, ...data] = rows;
      verified =
        !!header &&
        JSON.stringify(
          Array.from(header.cells).map((cell) => cell.textContent?.trim())
        ) === JSON.stringify(proof.columns) &&
        JSON.stringify(
          data.map((row) => ({
            id: notionId(row.id),
            values: Array.from(row.cells).map((cell) =>
              cell.textContent?.trim()
            ),
          }))
        ) === JSON.stringify(proof.rows);
    }
    if (verified) {
      const mark = block.ownerDocument.createElement(
        'notion-verified-database'
      );
      mark.setAttribute('source-id', id);
      mark.textContent = JSON.stringify(proof);
      block.replaceWith(mark);
    }
  }
}
