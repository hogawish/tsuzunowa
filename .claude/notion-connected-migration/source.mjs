// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { Marked } from 'marked';

import { createNotionApi } from './notion-api.mjs';
import { convertDatabase, dateRangeProperties } from './database.mjs';
import { normalizeMcpDatabase } from './mcp-database.mjs';
import { notionToggleMarkdown } from '../../packages/notion-migration/src/toggle-markdown.mjs';
import { calloutAppearance, notionCalloutMarkdown, safeCalloutLink } from '../../packages/notion-migration/src/callout.mjs';

const uuid = /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;
const notionUrlId = /(?:^|[-/])([a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/?$/i;
export const API_TREE_VERSION = 4;
export const PLUGIN_TREE_VERSION = 1;
export const UNAVAILABLE_DATABASE = 'database-source-unavailable';

export function notionId(value) {
  if (typeof value !== 'string') return null;
  if (uuid.test(value)) return value.replaceAll('-', '').toLowerCase();
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !/(^|\.)(notion\.so|notion\.site|notion\.com)$/i.test(url.hostname)) return null;
  return url.pathname.match(notionUrlId)?.[1].replaceAll('-', '').toLowerCase() ?? null;
}

export function safeLink(value) {
  if (typeof value !== 'string') return undefined;
  if (value.startsWith('/') && !value.startsWith('//')) {
    const relative = new URL(value, 'https://www.notion.so');
    if (relative.origin === 'https://www.notion.so' && notionId(relative.href)) return safeCalloutLink(relative.href);
  }
  return safeCalloutLink(value);
}

function colorBody(body, color) {
  for (const entry of body) {
    for (const run of entry.runs ?? [])
      if (!run.color && !run.marks?.includes('code')) run.color = color;
    if (entry.block) colorBody(entry.block.body, color);
    if (entry.toggle) colorBody(entry.toggle, color);
    for (const column of entry.columns ?? []) colorBody(column, color);
  }
}

export function createNotionReader(token, options) {
  const { get, paginate } = createNotionApi(token, options);

  const databaseConverters = new Map();
  const databaseMetadata = new Map();
  async function inspectDatabase(id, pageId, sourceBlockId) {
    const database = await get('/databases/' + id);
    const parent = database.parent;
    const inScope = !pageId ||
      (parent?.type === 'page_id' && notionId(parent.page_id) === pageId) ||
      (sourceBlockId && parent?.type === 'block_id' && notionId(parent.block_id) === sourceBlockId);
    assert(database.object === 'database' && notionId(database.id) === id && !database.in_trash &&
      !database.archived && inScope, 'Notion returned a database outside its planned parent page or block');
    const sources = database.data_sources;
    assert(Array.isArray(sources), 'Notion returned an invalid data source list');
    if (!sources.length) return { database, unavailable: true };
    const dataSourceId = notionId(sources[0]?.id);
    assert(dataSourceId, 'Notion returned an invalid data source ID');
    const source = await get('/data_sources/' + dataSourceId);
    const ownerId = notionId(source.parent?.database_id);
    assert(source.object === 'data_source' && notionId(source.id) === dataSourceId && ownerId,
      'Notion returned a data source without a valid database owner');
    return { database, source, dataSourceId, linked: ownerId !== id };
  }

  async function readDatabase(id, pageId, sourceBlockId) {
    const { database, source, dataSourceId, linked, unavailable } = databaseMetadata.get(id) ??
      await inspectDatabase(id, pageId, sourceBlockId);
    databaseMetadata.delete(id);
    assert(!unavailable,
      'The selected database has no accessible data source. Check the original database and its Notion connection.');
    assert(!linked, 'Select the original database instead of a linked database view');
    const details = [];
    if (database.data_sources.length > 1)
      details.push({ code: 'database-data-source', setting: 'only the first data source is imported' });
    const views = [];
    const version = '2026-12-01';
    try {
      for await (const ref of paginate('/views', { params: { database_id: id }, version })) {
        const viewId = notionId(ref.id);
        assert(viewId, 'Notion returned an invalid view ID');
        let view;
        try {
          view = await get('/views/' + viewId, { version });
        } catch (error) {
          if (![403, 404].includes(error.status)) throw error;
          details.push({ code: 'view-unavailable', setting: viewId });
          continue;
        }
        assert(view.object === 'view' && notionId(view.id) === viewId && notionId(view.parent?.database_id) === id,
          'Notion returned a view outside the database');
        if (view.data_source_id && notionId(view.data_source_id) !== dataSourceId) {
          details.push({ code: 'view-data-source', setting: 'view uses another data source', view: view.name });
          continue;
        }
        views.push(view);
      }
    } catch (error) {
      if (![403, 404].includes(error.status)) throw error;
      details.push({ code: 'view-unavailable', setting: 'view list unavailable' });
    }
    if (!views.length && !details.some(({ code }) => code === 'view-unavailable'))
      details.push({ code: 'view-unavailable', setting: 'no view configuration returned' });
    const entities = [];
    const ranges = new Set();
    for await (const row of paginate('/data_sources/' + dataSourceId + '/query', { query: true })) {
      const recordId = notionId(row.id);
      assert(recordId && row.object === 'page' && notionId(row.parent?.data_source_id) === dataSourceId,
        'Notion returned a record outside the selected data source');
      if (!row.in_trash && !row.archived) {
        entities.push({ id: recordId, kind: 'record' });
        for (const property of dateRangeProperties([row])) ranges.add(property);
      }
    }
    const properties = source.properties;
    // Kept with the plan: a resumed run converts its records without rereading
    // every row, and has to find the same end columns.
    const dateRanges = [...ranges].sort();
    const { settings, views: mappedViews, details: unmapped, record } = convertDatabase(id, { properties, views, dateRanges });
    databaseConverters.set(id, record);
    const allDetails = [...details, ...unmapped];
    return { title: database.title?.map((part) => part.plain_text ?? '').join('').trim() || 'Untitled database',
      url: safeLink(database.url) ?? 'https://www.notion.so/' + id, children: [], body: [], entities,
      database: { dataSourceId, properties, settings, views: mappedViews,
        ...(dateRanges.length && { dateRanges }) },
      details: allDetails, differences: [...new Set(allDetails.map(({ code }) => code))] };
  }

  return async (id, { kind = 'page', parent, sourceBlockId } = {}, parentPage) => {
    if (kind === 'database') return readDatabase(id, parent, sourceBlockId);
    const page = await get('/pages/' + id);
    assert(notionId(page.id) === id && page.object === 'page' && !page.in_trash && !page.archived,
      'Notion returned a different or archived page');
    const titleProperty = Object.values(page.properties ?? {}).find((property) => property.type === 'title');
    const title = titleProperty?.title?.map((item) => item.plain_text).join('').trim() || 'Untitled';
    const body = [];
    const pages = [];
    const entities = [];
    const differences = new Set();
    let record;
    const details = [];
    const unavailableDatabases = [];
    if (kind === 'record') {
      assert(notionId(page.parent?.data_source_id) === parentPage?.database?.dataSourceId,
        'Notion returned a record outside its planned data source');
      if (!databaseConverters.has(parent)) databaseConverters.set(parent,
        convertDatabase(parent, { properties: parentPage.database.properties, views: [],
          dateRanges: parentPage.database.dateRanges }).record);
      const converted = databaseConverters.get(parent)(page.properties);
      record = converted.fields;
      details.push(...converted.details);
      for (const { code } of details) differences.add(code);
    }
    function runsOf(items, colored = false) {
      return items.map((item) => {
        const annotations = item.annotations ?? {};
        const appearance = calloutAppearance(null, annotations.color);
        const unsupportedHighlight = appearance.attrs.blockBackground === 'brown';
        if (item.type === 'equation' || (annotations.color && annotations.color !== 'default' &&
          (!colored || appearance.differences.length || unsupportedHighlight))) differences.add('inline-format');
        if (colored && (appearance.differences.length || unsupportedHighlight)) differences.add('callout-color');
        const href = safeLink(item.href ?? item.text?.link?.url);
        if ((item.href || item.text?.link?.url) && !href) differences.add('unusable-link');
        const mention = item.mention;
        const page = ['page', 'database'].includes(mention?.type) ? notionId(mention[mention.type]?.id) : null;
        const marks = ['bold', 'italic', 'underline', 'strikethrough', 'code']
          .filter((mark) => annotations[mark]).map((mark) => mark === 'strikethrough' ? 'strike' : mark);
        // The editor's inline code mark excludes every other mark.
        const hasCode = colored && marks.includes('code');
        const code = hasCode && !href && !page;
        if (hasCode && (marks.length > 1 || href || page || appearance.textColor || appearance.attrs.blockBackground))
          differences.add('inline-format');
        return { text: item.plain_text ?? item.text?.content ?? '',
          href, page: page ?? undefined,
          marks: code ? ['code'] : hasCode ? marks.filter(mark => mark !== 'code') : marks,
          ...(colored && !code && appearance.textColor && { color: appearance.textColor }),
          ...(colored && !code && appearance.attrs.blockBackground && !unsupportedHighlight && { highlight: appearance.attrs.blockBackground }) };
      });
    }
    const placedNodes = new Set();
    const nativeNode = (destination, node, inContainer) => {
      if (inContainer && !placedNodes.has(node.id)) {
        placedNodes.add(node.id);
        destination.push({ node });
      } else destination.push({ runs: [{ text: node.title, page: node.id }] });
    };
    async function collect(blockId, depth = 0, destination = body, flattened = false, inContainer = false) {
      if (depth > 30) throw new Error('Notion block nesting exceeded the supported depth');
      let number = 0;
      for await (const block of paginate('/blocks/' + blockId + '/children')) {
        const data = block[block.type] ?? {};
        // Notion counts items until another kind of block comes between them.
        number = block.type === 'numbered_list_item' ? data.list_start_index ?? number + 1 : 0;
        if (block.type === 'callout') {
          const appearance = calloutAppearance(data.icon, data.color);
          appearance.differences.forEach(code => differences.add(code));
          if (Object.keys(data).some(key => !['rich_text', 'icon', 'color', 'children'].includes(key)))
            differences.add('callout-attributes');
          const content = [];
          const runs = runsOf(data.rich_text ?? [], true);
          if (runs.some(run => run.text)) content.push({ runs });
          if (block.has_children)
            await collect(notionId(block.id) ?? assert.fail('Notion returned an invalid Callout ID'), depth + 1, content, false, true);
          if (appearance.textColor) colorBody(content, appearance.textColor);
          destination.push({ block: { type: 'blockquote', attrs: appearance.attrs, body: content } });
          continue;
        }
        if (inContainer && ['bulleted_list_item', 'numbered_list_item', 'to_do', 'quote'].includes(block.type)) {
          const content = [{ runs: runsOf(data.rich_text ?? [], true) }];
          if (block.has_children)
            await collect(notionId(block.id) ?? assert.fail('Notion returned an invalid child block ID'), depth + 1, content, false, true);
          if (block.type === 'quote') destination.push({ block: { type: 'blockquote', body: content } });
          else {
            const type = block.type === 'to_do' ? 'taskList' : block.type === 'numbered_list_item' ? 'orderedList' : 'bulletList';
            const item = { block: { type: type === 'taskList' ? 'taskItem' : 'listItem',
              ...(type === 'taskList' && { attrs: { checked: !!data.checked } }), body: content } };
            const last = destination.at(-1);
            if (last?.block?.type === type) last.block.body.push(item);
            else destination.push({ block: { type, body: [item] } });
          }
          continue;
        }
        if (inContainer && ['image', 'file', 'pdf', 'video', 'audio'].includes(block.type)) {
          differences.add('block:' + block.type);
          differences.add('callout-attachment-unavailable');
          const href = safeLink(data[data.type]?.url) ?? 'https://www.notion.so/' + id + '#' + (notionId(block.id) ?? '');
          destination.push({ runs: [{ text: '[' + block.type + '] ', href }, ...runsOf(data.caption ?? [], true)] });
          continue;
        }
        if (block.type === 'column_list') {
          const columns = [];
          const ratios = [];
          const listId = notionId(block.id);
          assert(listId, 'Notion returned an invalid column list');
          for await (const column of paginate('/blocks/' + listId + '/children')) {
            const columnId = notionId(column.id);
            assert(column.type === 'column' && columnId, 'Notion returned an invalid column');
            const contents = [];
            await collect(columnId, depth + 2, contents, false, inContainer);
            columns.push(contents);
            ratios.push(column.column?.width_ratio);
          }
          if (columns.length < 2) {
            differences.add('block:column_list');
            destination.push(...columns.flat());
          } else {
            if (ratios.some((ratio) => ratio != null && Math.abs(ratio - 1 / columns.length) > 0.001))
              differences.add('column-width');
            destination.push({ columns });
          }
          continue;
        }
        if (block.type === 'child_database' && kind !== 'record') {
          const database = notionId(block.id);
          assert(database, 'Notion returned an invalid child database ID');
          const sourceBlockId = depth > 0 ? blockId : undefined;
          const metadata = await inspectDatabase(database, id, sourceBlockId);
          if (metadata.unavailable) {
            const title = data.title || 'Untitled database';
            const url = safeLink(metadata.database.url);
            const sourceUrl = notionId(url) === database ? url : 'https://www.notion.so/' + database;
            differences.add(UNAVAILABLE_DATABASE);
            unavailableDatabases.push({ id: database, parentId: id, ...(sourceBlockId && { sourceBlockId }),
              title, sourceUrl, reason: 'empty-data-sources' });
            destination.push({ runs: [{ text: title, href: sourceUrl }] });
            continue;
          }
          if (metadata.linked) {
            const title = data.title || 'Linked database view';
            differences.add('linked-database');
            details.push({ code: 'linked-database', setting: title });
            destination.push({ runs: [{ text: title,
              href: safeLink(metadata.database.url) ?? 'https://www.notion.so/' + database }] });
            continue;
          }
          databaseMetadata.set(database, metadata);
          entities.push({ id: database, kind: 'database',
            ...(sourceBlockId && { sourceBlockId }) });
          nativeNode(destination, { id: database, kind: 'database', title: data.title || 'Database' }, inContainer);
          continue;
        }
        if (block.type === 'child_page') {
          const child = notionId(block.id);
          assert(child, 'Notion returned an invalid child page ID');
          pages.push(child);
          nativeNode(destination, { id: child, kind: 'page', title: data.title || 'Child page' }, inContainer);
          continue;
        }
        if (block.type === 'link_to_page' && ['page_id', 'database_id'].includes(data.type)) {
          const target = notionId(data[data.type]);
          assert(target, 'Notion returned an invalid page reference');
          destination.push({ runs: [{ text: 'Linked page', page: target }] });
          continue;
        }
        const heading = /^heading_[1-4]$/.test(block.type) ? Number(block.type.at(-1)) : undefined;
        const level = heading && Math.min(heading, 3);
        const toggle = block.type === 'toggle' || (level && data.is_toggleable === true);
        if (heading === 4) differences.add('block:heading_4');
        const supported = ['paragraph', 'heading_1', 'heading_2', 'heading_3', 'toggle',
          'bulleted_list_item', 'numbered_list_item', 'to_do', 'quote', 'code'].includes(block.type);
        const prefix = { bulleted_list_item: '• ', numbered_list_item: number + '. ',
          to_do: data.checked ? '☑ ' : '☐ ', quote: '> ' }[block.type];
        if (!supported || prefix || flattened || block.type === 'code') differences.add('block:' + block.type);
        if (Array.isArray(data.rich_text)) {
          const runs = runsOf(data.rich_text, inContainer);
          if (prefix) runs.unshift({ text: prefix });
          if (toggle) {
            const children = [];
            if (block.has_children)
              await collect(notionId(block.id) ?? assert.fail('Notion returned an invalid toggle ID'), depth + 1, children, false, inContainer);
            destination.push({ runs, level, toggle: children });
            continue;
          }
          if (runs.some((run) => run.text) || (inContainer && block.type === 'paragraph'))
            destination.push({ runs, level });
        }
        // Follow content owned by an original synced block, never its mirrors.
        if (block.has_children && block.type !== 'child_database' &&
            (block.type !== 'synced_block' || data.synced_from === null))
          await collect(notionId(block.id) ?? assert.fail('Notion returned an invalid block ID'), depth + 1, destination, true, inContainer);
      }
    }
    await collect(id);
    return { title, url: safeLink(page.url) ?? 'https://www.notion.so/' + id,
      children: pages, body, differences: [...differences], apiTreeVersion: API_TREE_VERSION,
      ...(unavailableDatabases.length && { unavailableDatabases }),
      ...(entities.length && { entities }), ...(record && { record }), ...(details.length && { details }) };
  };
}

// The connector returns unindented Notion Markdown. Earlier captures used tab indentation.
const pluginMarkdown = new Marked({
  extensions: [notionCalloutMarkdown, notionToggleMarkdown, {
    name: 'notionEmptyParagraph',
    level: 'block',
    start: (src) => /^<p\s*\/>[ \t]*$/im.exec(src)?.index,
    tokenizer(src) {
      const match = /^<p\s*\/>[ \t]*(?:\r?\n|$)/i.exec(src);
      if (match) return { type: 'notionEmptyParagraph', raw: match[0] };
    },
  }, {
    name: 'notionColumns',
    level: 'block',
    start: (src) => /^<columns>[ \t]*$/m.exec(src)?.index,
    tokenizer(src) {
      const start = /^<columns>[ \t]*\n/.exec(src);
      if (!start) return;
      const columns = [];
      let lines = null;
      let indent;
      let ratio;
      let nested = 0;
      let fence;
      for (const match of src.slice(start[0].length).matchAll(/[^\n]*(?:\n|$)/g)) {
        const line = match[0].replace(/\n$/, '');
        const tag = line.trimEnd();
        if (!lines) {
          if (!tag) continue;
          if (tag === '</columns>' && columns.length >= 2) {
            const end = start[0].length + match.index + match[0].length;
            return { type: 'notionColumns', raw: src.slice(0, end), columns };
          }
          const open = /^(\t?)<column(?: ratio="([\d.]+)")?>$/.exec(tag);
          if (!open || (indent !== undefined && indent !== open[1])) return;
          indent = open[1];
          ratio = open[2] === undefined ? undefined : Number(open[2]);
          lines = [];
          continue;
        }
        if (indent && line.startsWith('\t\t')) {
          lines.push(line.slice(2));
          continue;
        }
        if (!indent) {
          const delimiter = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
          if (fence || delimiter) {
            if (!fence) fence = delimiter;
            else if (delimiter?.[0] === fence[0] && delimiter.length >= fence.length &&
                     tag.trim() === delimiter) fence = undefined;
            lines.push(line);
            continue;
          }
          if (tag === '<columns>') nested++;
          if (tag === '</columns>' && nested) {
            nested--;
            lines.push(line);
            continue;
          }
        }
        if (tag === indent + '</column>' && nested === 0) {
          columns.push({ markdown: lines.join('\n'), ratio });
          lines = null;
        } else if (!indent || !tag) lines.push(line);
        else return;
      }
    },
  }],
});

export function createPluginReader(snapshot) {
  assert(snapshot && Array.isArray(snapshot.pages), 'Expected a Notion plugin snapshot with a pages array');
  const pages = new Map();
  const databases = new Map();
  const records = new Map();
  for (const page of snapshot.pages) {
    const id = notionId(page.url);
    assert(id && !pages.has(id) && typeof page.title === 'string' && typeof page.markdown === 'string' &&
      Array.isArray(page.children) && Array.isArray(page.differences) &&
      page.differences.every((value) => typeof value === 'string' && /^[a-z][a-z0-9_-]*$/.test(value)),
    'Invalid or duplicate page in the Notion plugin snapshot');
    pages.set(id, page);
    for (const captured of page.databases ?? []) {
      const database = normalizeMcpDatabase(captured);
      const databaseId = notionId(database.url);
      assert(databaseId && !databases.has(databaseId) && Array.isArray(database.records) &&
        database.incomplete !== true, 'Invalid, duplicate or incomplete plugin database capture');
      const converted = convertDatabase(databaseId, database);
      converted.details.push(...(database.mcpDetails ?? []));
      if (!database.views.length)
        converted.details.push({ code: 'view-unavailable', setting: 'plugin did not return full view settings' });
      databases.set(databaseId, { input: database, converted, parent: id });
      for (const row of database.records) {
        const recordId = notionId(row.url);
        assert(recordId && !records.has(recordId) && typeof row.title === 'string' &&
          typeof row.markdown === 'string' && row.incomplete !== true,
        'Invalid, duplicate or incomplete plugin record capture');
        records.set(recordId, { input: row, parent: databaseId });
      }
    }
  }
  return async (id, { kind = 'page', parent } = {}) => {
    if (kind === 'database') {
      const database = databases.get(id);
      assert(database?.parent === parent, 'The plugin database was not captured from this parent');
      const { input, converted } = database;
      return { title: input.title?.trim() || 'Untitled database', url: safeLink(input.url),
        children: [], body: [], entities: input.records.map(({ url }) => ({ id: notionId(url), kind: 'record' })),
        database: { settings: converted.settings, views: converted.views }, details: converted.details,
        differences: [...new Set(converted.details.map(({ code }) => code))] };
    }
    const row = kind === 'record' ? records.get(id) : null;
    if (kind === 'record') assert(row?.parent === parent, 'The plugin record was not captured from this database');
    const page = row?.input ?? pages.get(id);
    assert(page, 'The Notion plugin snapshot is missing a listed child page');
    if (page.incomplete === true) throw new Error('Refetch the incomplete Notion plugin page before applying');
    const differences = new Set(page.differences ?? []);
    const details = [];
    const body = [];
    const placed = new Set();
    const children = (page.children ?? []).map((url) => {
      const child = notionId(url);
      assert(child && pages.has(child), 'The Notion plugin snapshot is missing a listed child page');
      return child;
    });
    const tagUrl = (tag) => tag.match(/\surl="([^"]+)"/)?.[1];
    const inlineTagMarks = { b: 'bold', i: 'italic', s: 'strike', u: 'underline' };
    function inline(tokens, marks = [], href, inContainer = false) {
      let mention;
      const htmlMarks = [];
      const runs = tokens.flatMap((token) => {
        const link = mention ?? href;
        const activeMarks = [...new Set([...marks, ...htmlMarks])];
        switch (token.type) {
          case 'strong': return inline(token.tokens, [...activeMarks, 'bold'], link, inContainer);
          case 'em': return inline(token.tokens, [...activeMarks, 'italic'], link, inContainer);
          case 'del': return inline(token.tokens, [...activeMarks, 'strike'], link, inContainer);
          case 'link': {
            const target = safeLink(token.href);
            if (!target) differences.add('unusable-link');
            return inline(token.tokens, activeMarks, target, inContainer);
          }
          case 'html': {
            const tag = /^<(\/?)(b|i|s|u)>$/i.exec(token.raw);
            if (tag) {
              const mark = inlineTagMarks[tag[2].toLowerCase()];
              if (!tag[1]) htmlMarks.push(mark);
              else if (htmlMarks.at(-1) === mark) htmlMarks.pop();
              else differences.add('markdown:html');
              return [];
            }
            if (/^<\/mention\s*>$/i.test(token.raw)) {
              mention = undefined;
              return [];
            }
            if (/^<mention\b[^<>]*>$/i.test(token.raw)) {
              const url = tagUrl(token.raw);
              const target = notionId(url);
              if (!target || /\btype="data_source"/i.test(token.raw)) {
                differences.add('markdown:mention');
                return [];
              }
              const source = safeLink(url);
              if (/\/\s*>$/.test(token.raw)) return [{ text: 'Linked page', page: target, href: source, marks: activeMarks }];
              mention = source;
              return [];
            }
            differences.add('markdown:html');
            return [];
          }
          case 'codespan':
            if (inContainer && (activeMarks.length || link)) differences.add('inline-format');
            return [{ text: token.text,
              marks: inContainer ? link ? activeMarks.filter(mark => mark !== 'code') : ['code'] : [...activeMarks, 'code'],
              href: link }];
          case 'br': return [{ text: '\n' }];
          case 'text':
          case 'escape': return token.tokens ? inline(token.tokens, activeMarks, link, inContainer) : [{ text: token.text, marks: activeMarks, href: link }];
          case 'image': {
            differences.add('markdown:image');
            if (!inContainer) return [];
            differences.add('callout-attachment-unavailable');
            return [{ text: '[image] ' + (token.text ?? ''), href: safeLink(token.href) }];
          }
          default:
            differences.add('markdown:' + token.type);
            return [];
        }
      });
      if (htmlMarks.length) differences.add('markdown:html');
      return runs;
    }
    function blocks(tokens, destination = body, inContainer = false) {
      for (const original of tokens) {
        // Marked treats custom tags on one line as paragraph inline HTML.
        // Only a complete standalone native child is a block reference.
        const token = inContainer && original.type === 'paragraph' &&
          (/^<(page|database|image|file|pdf|video|audio)\b[^<>]*(?:\/>|>[^<>]*<\/\1>)\s*$/i.test(original.raw.trim()) ||
            /^(?:<p\s*\/>\s*)+$/i.test(original.raw.trim()))
          ? { ...original, type: 'html' } : original;
        if (token.type === 'space') continue;
        if (token.type === 'notionEmptyParagraph') {
          if (inContainer) destination.push({ runs: [] });
        } else if (token.type === 'notionCallout') {
          const appearance = calloutAppearance(token.icon, token.color);
          for (const code of [...token.differences, ...appearance.differences]) differences.add(code);
          const content = [];
          blocks(pluginMarkdown.lexer(token.body), content, true);
          if (appearance.textColor) colorBody(content, appearance.textColor);
          destination.push({ block: { type: 'blockquote', attrs: appearance.attrs, body: content } });
        } else if (token.type === 'notionColumns') {
          if (token.columns.some(({ ratio }) => ratio != null && Math.abs(ratio - 100 / token.columns.length) > 0.1))
            differences.add('column-width');
          const columns = token.columns.map(({ markdown }) => {
            const contents = [];
            blocks(pluginMarkdown.lexer(markdown), contents, inContainer);
            return contents;
          });
          destination.push({ columns });
        } else if (token.type === 'notionToggle') {
          if (token.level > 3) differences.add('markdown:heading-depth');
          const runs = inline(pluginMarkdown.Lexer.lexInline(token.title), [], undefined, inContainer);
          const children = [];
          blocks(pluginMarkdown.lexer(token.body), children, inContainer);
          destination.push({ runs, level: token.level ? Math.min(3, token.level) : undefined, toggle: children });
        } else if (['paragraph', 'heading', 'text'].includes(token.type)) {
          if (token.depth > 3) differences.add('markdown:heading-depth');
          const runs = inline(token.tokens ?? [token], [], undefined, inContainer);
          if (runs.some((run) => run.text)) destination.push({ runs, level: token.depth ? Math.min(3, token.depth) : undefined });
        } else if (token.type === 'html' && /^<page\b[^<>]*>[\s\S]*<\/page>\s*$/i.test(token.raw)) {
          const child = notionId(tagUrl(token.raw));
          assert(children.includes(child), 'The Notion plugin snapshot omitted a native child page');
          if (destination !== body) {
            destination.push(inContainer && !placed.has(child)
              ? { node: { id: child, kind: 'page', title: pages.get(child).title } }
              : { runs: [{ text: pages.get(child).title, page: child }] });
            placed.add(child);
          }
        } else if (token.type === 'html' && /^<database\b/i.test(token.raw.trim())) {
          const url = tagUrl(token.raw);
          const database = databases.get(notionId(url));
          if (database?.parent !== id) {
            differences.add('database-unavailable');
            details.push({ code: 'database-unavailable', setting: 'plugin did not return complete database metadata' });
            if (safeLink(url)) destination.push({ runs: [{ text: 'Database', href: safeLink(url) }] });
          } else if (destination !== body) {
            const databaseId = notionId(url);
            destination.push(inContainer && !placed.has(databaseId)
              ? { node: { id: databaseId, kind: 'database', title: database.input.title || 'Database' } }
              : { runs: [{ text: database.input.title || 'Database', page: databaseId }] });
            placed.add(databaseId);
          }
        } else if (token.type === 'html' && /^(?:<p\s*\/>\s*)+$/i.test(token.raw)) {
          if (inContainer)
            for (const _ of token.raw.matchAll(/<p\s*\/>/gi)) destination.push({ runs: [] });
          continue;
        } else if (token.type === 'html' && /^<mention\b[^<>]*\/\s*>\s*$/i.test(token.raw)) {
          const runs = inline([{ ...token, raw: token.raw.trim() }]);
          if (runs.length) destination.push({ runs });
        } else if (inContainer && token.type === 'html' && /^<(image|file|pdf|video|audio)\b/i.test(token.raw.trim())) {
          differences.add('markdown:html');
          differences.add('callout-attachment-unavailable');
          const kind = /^<(\w+)/.exec(token.raw.trim())[1];
          const url = /\b(?:src|source|url)="([^"]*)"/i.exec(token.raw)?.[1];
          const caption = token.raw.replace(/<[^>]*>/g, '').trim();
          destination.push({ runs: [{ text: '[' + kind + '] ' + caption, href: safeLink(url) }] });
        } else if (token.type === 'list') {
          if (inContainer) {
            const task = token.items.every(item => item.task);
            destination.push({ block: { type: task ? 'taskList' : token.ordered ? 'orderedList' : 'bulletList',
              ...(token.ordered && { attrs: { start: token.start } }),
              body: token.items.map(item => {
                const content = [];
                blocks(item.tokens, content, true);
                return { block: { type: task ? 'taskItem' : 'listItem',
                  ...(task && { attrs: { checked: !!item.checked } }), body: content } };
              }) } });
          } else {
            differences.add('markdown:list');
            for (const [index, item] of token.items.entries()) {
              const at = destination.length;
              blocks(item.tokens, destination);
              const text = item.task ? (item.checked ? '☑ ' : '☐ ')
                : token.ordered ? (token.start || 1) + index + '. ' : '• ';
              const line = destination[at];
              if (line?.runs) line.runs.unshift({ text });
              else destination.splice(at, 0, { runs: [{ text }] });
            }
          }
        } else if (token.type === 'blockquote') {
          if (inContainer) {
            const content = [];
            blocks(token.tokens, content, true);
            destination.push({ block: { type: 'blockquote', body: content } });
          } else {
            differences.add('markdown:blockquote');
            blocks(token.tokens, destination);
          }
        } else if (token.type === 'code') {
          differences.add('markdown:code');
          destination.push({ runs: [{ text: token.text, marks: ['code'] }] });
        } else {
          differences.add('markdown:' + token.type);
          if (token.type === 'html' && /<\/?callout\b/i.test(token.raw)) {
            differences.add('callout-structure');
            destination.push({ runs: [{ text: token.raw.replace(/<[^>]*>/g, '') }] });
          } else if (inContainer && token.type === 'html') {
            const text = token.raw.replace(/<[^>]*>/g, '').trim();
            if (text) destination.push({ runs: [{ text }] });
          }
        }
      }
    }
    blocks(pluginMarkdown.lexer(page.markdown));
    for (const child of children)
      if (!placed.has(child)) body.push({ runs: [{ text: pages.get(child).title, page: child }] });
    const entities = (page.databases ?? []).map((database) => {
      const id = notionId(database.url);
      if (!placed.has(id)) body.push({ runs: [{ text: database.title || 'Database', page: id }] });
      return { id, kind: 'database' };
    });
    const converted = row && databases.get(parent).converted.record(page.properties);
    for (const detail of converted?.details ?? []) {
      differences.add(detail.code);
      details.push(detail);
    }
    return { title: page.title.trim() || 'Untitled', url: safeLink(page.url), pluginTreeVersion: PLUGIN_TREE_VERSION,
      children, body, differences: [...differences], ...(details.length && { details }),
      ...(entities.length && { entities }), ...(row && { record: converted.fields }) };
  };
}
