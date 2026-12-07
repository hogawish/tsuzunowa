// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { marked } from 'marked';

const uuid = /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;
const notionUrlId = /(?:^|[-/])([a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/?$/i;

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
    if (relative.origin === 'https://www.notion.so' && notionId(relative.href)) return relative.href;
  }
  if (!URL.canParse(value)) return undefined;
  const url = new URL(value);
  if (url.username || url.password || !['http:', 'https:', 'mailto:', 'tel:'].includes(url.protocol)) return undefined;
  // Signed Notion attachment links expire and can grant access to private files.
  if ([...url.searchParams.keys()].some((key) => /^(x-amz-|x-goog-|signature$|awsaccesskeyid$)/i.test(key))) return undefined;
  return url.href;
}

export function createNotionReader(token, { request = fetch, delay = wait } = {}) {
  assert(token, 'Set NOTION_MIGRATION_TOKEN to a read-only Notion integration token');
  const headers = { Authorization: 'Bearer ' + token, 'Notion-Version': '2026-03-11' };
  async function get(path) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const response = await request('https://api.notion.com/v1' + path, {
        headers, redirect: 'error', signal: AbortSignal.timeout(30000),
      });
      if (response.ok) return response.json().catch(() => { throw new Error('Notion returned an invalid response'); });
      if (response.status !== 429 || attempt === 4)
        throw new Error('Notion read failed (' + response.status + '). Check the integration and page access.');
      const seconds = Number(response.headers.get('retry-after') ?? 1);
      assert(Number.isFinite(seconds) && seconds >= 0 && seconds <= 600,
        'Notion requested a long pause. Resume this plan later.');
      await response.body?.cancel();
      await delay(Math.max(1, seconds) * 1000);
    }
  }

  async function* children(id) {
    let cursor;
    const visited = new Set();
    do {
      const params = new URLSearchParams({ page_size: '100' });
      if (cursor) params.set('start_cursor', cursor);
      const result = await get('/blocks/' + id + '/children?' + params);
      assert(Array.isArray(result.results) && typeof result.has_more === 'boolean',
        'Notion returned an invalid block page');
      yield* result.results;
      if (!result.has_more) break;
      cursor = result.next_cursor;
      assert(cursor && !visited.has(cursor), 'Notion block pagination did not advance');
      visited.add(cursor);
    } while (cursor);
  }

  return async (id) => {
    const page = await get('/pages/' + id);
    assert(notionId(page.id) === id && page.object === 'page' && !page.in_trash && !page.archived,
      'Notion returned a different or archived page');
    const titleProperty = Object.values(page.properties ?? {}).find((property) => property.type === 'title');
    const title = titleProperty?.title?.map((item) => item.plain_text).join('').trim() || 'Untitled';
    const body = [];
    const pages = [];
    const differences = new Set();
    async function collect(blockId, depth = 0) {
      if (depth > 30) throw new Error('Notion block nesting exceeded the supported depth');
      for await (const block of children(blockId)) {
        const data = block[block.type] ?? {};
        if (block.type === 'child_page') {
          const child = notionId(block.id);
          assert(child, 'Notion returned an invalid child page ID');
          pages.push(child);
          body.push({ runs: [{ text: data.title || 'Child page', page: child }] });
          continue;
        }
        if (block.type === 'link_to_page' && data.type === 'page_id') {
          const target = notionId(data.page_id);
          assert(target, 'Notion returned an invalid page reference');
          body.push({ runs: [{ text: 'Linked page', page: target }] });
          continue;
        }
        const supported = ['paragraph', 'heading_1', 'heading_2', 'heading_3',
          'bulleted_list_item', 'numbered_list_item', 'to_do', 'quote', 'code'].includes(block.type);
        const prefix = { bulleted_list_item: '• ', numbered_list_item: '1. ',
          to_do: data.checked ? '☑ ' : '☐ ', quote: '> ' }[block.type];
        if (!supported || prefix || depth || block.type === 'code') differences.add('block:' + block.type);
        if (Array.isArray(data.rich_text)) {
          const runs = data.rich_text.map((item) => {
            const annotations = item.annotations ?? {};
            if (item.type === 'equation' || (annotations.color && annotations.color !== 'default'))
              differences.add('inline-format');
            const href = safeLink(item.href ?? item.text?.link?.url);
            if ((item.href || item.text?.link?.url) && !href) differences.add('unusable-link');
            const mention = item.mention;
            const page = mention?.type === 'page' ? notionId(mention.page?.id) : null;
            const marks = ['bold', 'italic', 'underline', 'strikethrough', 'code']
              .filter((mark) => annotations[mark]).map((mark) => mark === 'strikethrough' ? 'strike' : mark);
            return { text: item.plain_text ?? item.text?.content ?? '', href, page: page ?? undefined, marks };
          });
          if (prefix) runs.unshift({ text: prefix });
          if (runs.some((run) => run.text)) {
            const level = /^heading_[1-3]$/.test(block.type) ? Number(block.type.at(-1)) : undefined;
            body.push({ runs, level });
          }
        }
        // A database is a separate data source, not an ordinary subpage.
        if (block.has_children && block.type !== 'child_database' && block.type !== 'synced_block')
          await collect(notionId(block.id) ?? assert.fail('Notion returned an invalid block ID'), depth + 1);
      }
    }
    await collect(id);
    return { title, url: safeLink(page.url) ?? 'https://www.notion.so/' + id,
      children: pages, body, differences: [...differences] };
  };
}

export function createPluginReader(snapshot) {
  assert(snapshot && Array.isArray(snapshot.pages), 'Expected a Notion plugin snapshot with a pages array');
  const pages = new Map();
  for (const page of snapshot.pages) {
    const id = notionId(page.url);
    assert(id && !pages.has(id) && typeof page.title === 'string' && typeof page.markdown === 'string' &&
      Array.isArray(page.children) && Array.isArray(page.differences) &&
      page.differences.every((value) => typeof value === 'string' && /^[a-z][a-z0-9_-]*$/.test(value)),
    'Invalid or duplicate page in the Notion plugin snapshot');
    pages.set(id, page);
  }
  return async (id) => {
    const page = pages.get(id);
    assert(page, 'The Notion plugin snapshot is missing a listed child page');
    if (page.incomplete === true) throw new Error('Refetch the incomplete Notion plugin page before applying');
    const differences = new Set(page.differences);
    const body = [];
    const children = page.children.map((url) => {
      const child = notionId(url);
      assert(child && pages.has(child), 'The Notion plugin snapshot is missing a listed child page');
      return child;
    });
    const tagUrl = (tag) => tag.match(/\surl="([^"]+)"/)?.[1];
    function inline(tokens, marks = [], href) {
      let mention;
      return tokens.flatMap((token) => {
        const link = mention ?? href;
        switch (token.type) {
          case 'strong': return inline(token.tokens, [...marks, 'bold'], link);
          case 'em': return inline(token.tokens, [...marks, 'italic'], link);
          case 'del': return inline(token.tokens, [...marks, 'strike'], link);
          case 'link': {
            const target = safeLink(token.href);
            if (!target) differences.add('unusable-link');
            return inline(token.tokens, marks, target);
          }
          case 'html': {
            if (/^<\/mention\s*>$/i.test(token.raw)) {
              mention = undefined;
              return [];
            }
            if (/^<mention\b[^<>]*>$/i.test(token.raw)) {
              const url = tagUrl(token.raw);
              const target = notionId(url);
              if (!target || /\btype="(?:database|data_source)"/i.test(token.raw)) {
                differences.add('markdown:mention');
                return [];
              }
              const source = safeLink(url);
              if (/\/\s*>$/.test(token.raw)) return [{ text: 'Linked page', page: target, href: source, marks }];
              mention = source;
              return [];
            }
            differences.add('markdown:html');
            return [];
          }
          case 'codespan': return [{ text: token.text, marks: [...marks, 'code'], href: link }];
          case 'br': return [{ text: '\n' }];
          case 'text':
          case 'escape': return token.tokens ? inline(token.tokens, marks, link) : [{ text: token.text, marks, href: link }];
          default:
            differences.add('markdown:' + token.type);
            return [];
        }
      });
    }
    function blocks(tokens) {
      for (const token of tokens) {
        if (token.type === 'space') continue;
        if (['paragraph', 'heading', 'text'].includes(token.type)) {
          if (token.depth > 3) differences.add('markdown:heading-depth');
          const runs = inline(token.tokens ?? [token]);
          if (runs.some((run) => run.text)) body.push({ runs, level: token.depth ? Math.min(3, token.depth) : undefined });
        } else if (token.type === 'html' && /^<page\b[^<>]*>[\s\S]*<\/page>\s*$/i.test(token.raw)) {
          assert(children.includes(notionId(tagUrl(token.raw))), 'The Notion plugin snapshot omitted a native child page');
        } else if (token.type === 'html' && /^<p\s*\/>\s*$/i.test(token.raw)) {
          continue;
        } else if (token.type === 'html' && /^<mention\b[^<>]*\/\s*>\s*$/i.test(token.raw)) {
          const runs = inline([{ ...token, raw: token.raw.trim() }]);
          if (runs.length) body.push({ runs });
        } else if (token.type === 'list') {
          differences.add('markdown:list');
          for (const item of token.items) blocks(item.tokens);
        } else if (token.type === 'blockquote') {
          differences.add('markdown:blockquote');
          blocks(token.tokens);
        } else if (token.type === 'code') {
          differences.add('markdown:code');
          body.push({ runs: [{ text: token.text, marks: ['code'] }] });
        } else differences.add('markdown:' + token.type);
      }
    }
    blocks(marked.lexer(page.markdown));
    for (const child of children)
      body.push({ runs: [{ text: pages.get(child).title, page: child }] });
    return { title: page.title.trim() || 'Untitled', url: safeLink(page.url),
      children, body, differences: [...differences] };
  };
}
