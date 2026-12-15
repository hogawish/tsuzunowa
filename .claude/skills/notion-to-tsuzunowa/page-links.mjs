// SPDX-License-Identifier: Apache-2.0
import path from 'node:path';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';

const MAX_BYTES = 256 * 1024 * 1024;
const htmlFile = /\.html?$/i;
const pageId = /(?:^|[^a-f\d])([a-f\d]{32}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i;
const stem = (name) => name.replace(/\.(html?|csv)$/i, '');
const fileTitle = (name) => stem(path.posix.basename(name)).replace(/ [a-f\d]{32}$/i, '') || 'Untitled';
const encodePath = (name) => name.split('/').map(encodeURIComponent).join('/');

export async function preparePageLinks(page, archive) {
  let uncompressed = 0;
  let entries = 0;
  const files = new Map();
  function unpack(bytes, depth = 0) {
    if (depth > 3) throw new Error('ZIP wrapper nesting exceeds three levels');
    const names = new Set();
    const part = unzipSync(bytes, { filter(entry) {
      const name = entry.name.normalize('NFC');
      uncompressed += entry.originalSize;
      if (++entries > 10000 || uncompressed > MAX_BYTES) throw new Error('ZIP exceeds unpacking limits');
      if (/^[/\\]|^[a-z]:|\\|[\x00-\x1f]/i.test(name) ||
          name.split('/').some((piece) => piece === '.' || piece === '..') || names.has(name)) {
        throw new Error('Unsafe or duplicate ZIP path');
      }
      names.add(name);
      return !name.endsWith('/') && !name.startsWith('__MACOSX/') && !path.posix.basename(name).startsWith('.');
    } });
    const members = Object.entries(part);
    if (members.length && members.every(([name]) => /\.zip$/i.test(name))) {
      for (const [, nested] of members) unpack(nested, depth + 1);
      return;
    }
    for (const [rawName, value] of members) {
      const name = rawName.normalize('NFC');
      if (files.has(name)) throw new Error('Duplicate path across ZIP parts');
      files.set(name, value);
    }
  }
  unpack(archive);

  const inspectHtml = async (name, patches = null) => page.evaluate(({ html, patches }) => {
    const template = document.createElement('template');
    template.innerHTML = html;
    const scope = template.content.querySelector('.page-body,main,article') ?? template.content;
    const anchors = [...scope.querySelectorAll('a[href]')].filter((a) =>
      !a.closest('header, .page-title, head, nav, figure.file, a[download], table.collection-content'));
    if (patches) {
      for (const [index, href] of patches) anchors[index].setAttribute('href', href);
      return template.innerHTML;
    }
    const title = template.content.querySelector('h1.page-title,header h1,title')?.textContent?.trim();
    const columnGroups = [...scope.querySelectorAll('.column-list, [data-type="column_list"]')];
    const columnCounts = columnGroups.map((group) =>
      [...group.children].filter((child) => child.matches('.column, [data-type="column"]')).length
    ).sort((a, b) => a - b);
    const customColumnWidths = columnGroups.some((group) =>
      new Set([...group.children].map((column) => column.style?.width).filter(Boolean)).size > 1
    );
    return {
      title,
      columnCounts,
      customColumnWidths,
      canonical: template.content.querySelector('link[rel="canonical"]')?.getAttribute('href') ??
        template.content.querySelector('meta[property="og:url"]')?.getAttribute('content'),
      differences: [
        ['columns', '.column-list, [data-type="column_list"]'],
        ['callout', 'figure.callout, .callout, [data-type="callout"]'],
        ['embeds', 'iframe, [data-type="embed"]'],
        ['database-view', 'table.collection-content'],
      ].filter(([, selector]) => scope.querySelector(selector)).map(([code]) => code),
      anchors: anchors.map((a) => a.getAttribute('href')),
      attachments: [...template.content.querySelectorAll('a[download], figure.file a[href]')]
        .map((a) => a.getAttribute('href')?.trim()).filter(Boolean),
    };
  }, { html: strFromU8(files.get(name)), patches });

  const documents = new Map();
  const attachments = new Set();
  for (const name of files.keys()) {
    if (!htmlFile.test(name)) continue;
    const inspected = await inspectHtml(name);
    documents.set(name, { ...inspected, title: inspected.title || fileTitle(name) });
    for (const href of inspected.attachments) attachments.add(relativeTarget(name, href));
  }
  for (const attachment of attachments) documents.delete(attachment);
  if ([...files.keys()].some((name) => /\.md$/i.test(name) && !attachments.has(name))) {
    throw new Error('Export as HTML so page links can be verified across the full tree');
  }
  const targets = new Map([...documents].map(([file, item]) => [file, item.title]));
  for (const file of files.keys()) {
    if (/\.csv$/i.test(file) && !attachments.has(file)) {
      const paired = [...documents.keys()].find((name) => stem(name) === stem(file));
      targets.set(file, paired ? targets.get(paired) : fileTitle(file));
    }
  }

  const byId = new Map();
  for (const file of targets.keys()) {
    const id = identifier(stem(path.posix.basename(file)));
    if (!id) continue;
    const existing = byId.get(id);
    if (!byId.has(id)) byId.set(id, file);
    else if (existing && stem(existing) === stem(file)) {
      if (htmlFile.test(file)) byId.set(id, file);
    } else byId.set(id, null);
  }

  const links = [];
  const unresolved = [];
  const originalUrls = new Map();
  let prewritten = 0;
  for (const [from, doc] of documents) {
    const updates = [];
    for (const [index, originalHref] of doc.anchors.entries()) {
      const href = originalHref.trim();
      const notionId = notionPageId(href);
      const local = relativeTarget(from, href);
      const to = notionId ? byId.get(notionId) : local;
      if (targets.has(to)) {
        const canonical = !htmlFile.test(to)
          ? ([...documents.keys()].find((name) => stem(name) === stem(to)) ?? to) : to;
        links.push({ from, to: canonical });
        if (notionId && !originalUrls.has(canonical)) originalUrls.set(canonical, notionUrl(href));
        if (href.includes('#') && !doc.differences.includes('heading-link')) {
          doc.differences.push('heading-link');
        }
        if (notionId || href.startsWith('#') || href !== originalHref) {
          const relative = path.posix.relative(path.posix.dirname(from), canonical);
          updates.push([index, encodePath(relative) + (href.includes('#') ? '#' + href.split('#').at(-1) : '')]);
        }
      } else if (notionId || (local && htmlFile.test(local) && !files.has(local))) {
        unresolved.push({ from, href });
      }
    }
    if (updates.length) {
      files.set(from, strToU8(await inspectHtml(from, updates)));
      prewritten += updates.length;
    }
  }
  // Match paths to imported nodes through their nearest imported ancestor, never
  // by title alone. Ambiguous IDs or duplicate sibling titles stay unresolved.
  const byStem = new Map();
  for (const file of targets.keys()) {
    const existing = byStem.get(stem(file));
    if (!existing || htmlFile.test(file)) byStem.set(stem(file), file);
  }
  const pages = [...targets].map(([file, title]) => {
    let dir = path.posix.dirname(file);
    while (dir !== '.' && !byStem.has(dir)) dir = path.posix.dirname(dir);
    const document = documents.get(file);
    const canonical = notionUrl(document?.canonical);
    const givenUrl = canonical ?? originalUrls.get(file);
    const id = identifier(stem(path.posix.basename(file)));
    return {
      file, title, parent: byStem.get(dir) ?? null, html: !!document,
      sourceUrl: givenUrl ?? (id ? 'https://www.notion.so/' + id : null),
      ...(document?.columnCounts.length ? { columnCounts: document.columnCounts,
        customColumnWidths: document.customColumnWidths } : {}),
      sourceUrlBasis: givenUrl ? 'HTML' : id ? 'ファイル名のページID' : '取得不可',
      differences: [...new Set([...(document?.differences ?? []),
        ...(!document && /\.csv$/i.test(file) && byStem.get(stem(file)) === file ? ['database-view'] : [])])],
    };
  });
  const prepared = prewritten ? Buffer.from(zipSync(Object.fromEntries(files), { level: 3 })) : archive;
  return { archive: prepared, plan: { pages, links, unresolved, prewritten } };
}

function identifier(text) {
  return pageId.exec(text)?.[1]?.replaceAll('-', '').toLowerCase() ?? null;
}

function notionPageId(href) {
  try {
    const url = new URL(href.startsWith('//') ? 'https:' + href : href);
    if (!['https:', 'http:'].includes(url.protocol) ||
        !(url.hostname === 'app.notion.com' || /(^|\.)(notion\.so|notion\.site)$/i.test(url.hostname))) return null;
    return identifier(decodeURIComponent(url.pathname.split('/').filter(Boolean).at(-1) ?? ''));
  } catch {
    return null;
  }
}

function notionUrl(href) {
  if (!href || !notionPageId(href)) return null;
  const url = new URL(href.startsWith('//') ? 'https:' + href : href);
  return url.origin + url.pathname;
}

function relativeTarget(from, href) {
  if (href.startsWith('#')) return from;
  if (!href || /^[a-z][a-z\d+.-]*:|^[/\\]/i.test(href)) return null;
  try {
    const target = path.posix.join(path.posix.dirname(from),
      decodeURIComponent(href.split(/[?#]/)[0]).replaceAll('\\', '/')).normalize('NFC');
    return target.startsWith('../') || target.startsWith('/') ? null : target;
  } catch {
    return null;
  }
}

export function verifyPageLinks(plan, rootId, nodes, references, hierarchy) {
  const mapped = new Map();
  if (hierarchy) {
    const paths = new Map(hierarchy.map((item) => [item.file, item]));
    const stems = new Map();
    const byParent = new Map();
    for (const item of hierarchy) {
      const key = stem(item.file);
      stems.set(key, stems.has(key) ? null : item.file);
    }
    for (const node of nodes) {
      const siblings = byParent.get(node.parent) ?? new Map();
      siblings.set(node.name, siblings.has(node.name) ? null : node.id);
      byParent.set(node.parent, siblings);
    }
    const resolved = new Map();
    const resolve = (file) => {
      if (resolved.has(file)) return resolved.get(file);
      const item = paths.get(file);
      if (!item) return null;
      resolved.set(file, null);
      const parent = item.parent ? resolve(item.parent) : rootId;
      const id = parent ? byParent.get(parent)?.get(item.title) : null;
      resolved.set(file, id);
      return id;
    };
    for (const { file } of plan.pages) {
      const actual = paths.has(file) ? file : stems.get(stem(file));
      const id = actual && resolve(actual);
      if (id) mapped.set(file, id);
    }
  } else {
    for (const item of [...plan.pages].sort((a, b) => a.file.split('/').length - b.file.split('/').length)) {
      const parent = item.parent ? mapped.get(item.parent) : rootId;
      if (!parent) continue;
      const matches = nodes.filter((node) => node.parent === parent && node.name === item.title);
      if (matches.length === 1) mapped.set(item.file, matches[0].id);
    }
  }
  const edges = new Map();
  const key = (from, to) => from + '/' + to;
  for (const ref of references) {
    const edge = key(ref.from, ref.to);
    edges.set(edge, (edges.get(edge) ?? 0) + 1);
  }
  const missing = plan.links.filter((link) => {
    const from = mapped.get(link.from);
    const to = mapped.get(link.to);
    if (!from || !to) return true;
    const edge = key(from, to);
    if (!edges.get(edge)) return true;
    edges.set(edge, edges.get(edge) - 1);
    return false;
  });
  return { mapped, missing, summary: {
    expected: plan.links.length,
    verified: plan.links.length - missing.length,
    outsideZip: plan.unresolved.length,
  } };
}
