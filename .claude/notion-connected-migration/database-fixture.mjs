// SPDX-License-Identifier: Apache-2.0
// Synthetic Notion HTTP responses used by unit tests and Bridge acceptance.
import assert from 'node:assert/strict';

export const rootId = '1'.repeat(32);
export const databaseId = '2'.repeat(32);
const sourceId = '3'.repeat(32);
const tableId = '4'.repeat(32);
const boardId = '5'.repeat(32);
const galleryId = '6'.repeat(32);
const rowIds = ['7', '8', '9', 'a'].map((digit) => digit.repeat(32));
const notion = (id) => 'https://www.notion.so/' + id;
const text = (plain_text, href) => ({ type: 'text', plain_text, href });
const block = (type, attributes, id = 'c'.repeat(32)) => ({ type, id, [type]: attributes });
const reply = (data) => Response.json(data);
const pageOf = (results) => reply({ results, has_more: false, next_cursor: null });
const active = { id: 'active', name: 'In progress', color: 'blue' };
const done = { id: 'done', name: 'Done', color: 'green' };
const columns = {
  Task: { id: 'title', name: 'Task', type: 'title', title: {} },
  Status: { id: '%40C~O', name: 'Status', type: 'status', status: { options: [active, done] } },
  Priority: { id: 'prio', name: 'Priority', type: 'number', number: {} },
  Archived: { id: 'arch', name: 'Archived', type: 'checkbox', checkbox: {} },
  Formula: { id: 'form', name: 'Formula', type: 'formula', formula: {} },
};

function row(index) {
  return {
    object: 'page', id: rowIds[index], url: notion(rowIds[index]),
    parent: { type: 'data_source_id', data_source_id: sourceId },
    properties: {
      Task: { id: 'title', type: 'title', title: [text(['Bravo', 'Alpha', 'Done item', 'Hidden'][index])] },
      Status: { id: '%40C~O', type: 'status', status: index === 2 ? done : active },
      Priority: { id: 'prio', type: 'number', number: [4, 4, 2, 99][index] },
      Archived: { id: 'arch', type: 'checkbox', checkbox: index === 3 },
    },
  };
}

function view(id) {
  const common = {
    object: 'view', id, parent: { type: 'database_id', database_id: databaseId },
    data_source_id: sourceId,
  };
  const sorts = [{ property: 'Priority', direction: 'descending' }, { property: 'Task', direction: 'ascending' }];
  switch (id) {
    case tableId:
      return { ...common, name: 'Open tasks', type: 'table', sorts,
        filter: { and: [
          { property: 'arch', checkbox: { equals: false } },
          { property: 'Priority', number: { greater_than: 0 } },
        ] },
        configuration: { type: 'table', properties: [
          { property_id: 'title', visible: true, width: 260 },
          { property_id: 'prio', visible: true }, { property_id: '@C~O', visible: true },
          { property_id: 'arch', visible: false },
        ] } };
    case boardId:
      return { ...common, name: 'By status', type: 'board', sorts,
        filter: { property: 'Status', status: { equals: 'In progress' } },
        configuration: { type: 'board',
          group_by: { type: 'status', property_id: '@C~O', group_by: 'option', sort: { type: 'manual' } },
          sub_group_by: { type: 'number', property_id: 'prio' } } };
    default: return { ...common, name: 'Covers', type: 'gallery' };
  }
}

export async function notionFixtureRequest(input, options) {
  const url = new URL(input);
  assert.equal(url.origin, 'https://api.notion.com');
  const [, , route, id, action] = url.pathname.split('/');
  if (route === 'pages') {
    if (id === rootId) return reply({ object: 'page', id, url: notion(id),
      properties: { title: { type: 'title', title: [text('Fixture tree')] } } });
    assert(rowIds.includes(id), 'The reader must not fetch outside the fixture tree');
    return reply(row(rowIds.indexOf(id)));
  }
  if (route === 'blocks') {
    assert.equal(action, 'children');
    if (id === rootId) return pageOf([block('child_database', { title: 'Tasks' }, databaseId)]);
    return pageOf([block('paragraph', { rich_text: [text('Open workspace notes', notion(rootId))] })]);
  }
  if (route === 'databases') {
    assert.equal(id, databaseId);
    return reply({ object: 'database', id, url: notion(id), title: [text('Tasks')],
      parent: { type: 'page_id', page_id: rootId }, data_sources: [{ id: sourceId, name: 'Tasks' }] });
  }
  if (route === 'views') {
    assert.equal(options.headers['Notion-Version'], '2026-12-01');
    if (id) return reply(view(id));
    assert.equal(url.searchParams.get('database_id'), databaseId);
    return url.searchParams.has('start_cursor') ? pageOf([{ object: 'view', id: galleryId }]) :
      reply({ results: [tableId, boardId].map((id) => ({ object: 'view', id })),
        has_more: true, next_cursor: 'more-views' });
  }
  assert.equal(route, 'data_sources');
  assert.equal(id, sourceId);
  if (!action) return reply({ object: 'data_source', id, properties: columns,
    parent: { type: 'database_id', database_id: databaseId } });
  assert.equal(action, 'query');
  assert.equal(options.method, 'POST');
  const query = JSON.parse(options.body);
  assert.deepEqual(Object.keys(query).sort(), query.start_cursor ? ['page_size', 'start_cursor'] : ['page_size']);
  return query.start_cursor ? pageOf([row(2), row(3)]) :
    reply({ results: [row(0), row(1)], has_more: true, next_cursor: 'more-records' });
}

export function pluginFixture() {
  return { pages: [{ title: 'Fixture tree', url: notion(rootId), children: [], markdown: '',
    differences: [], databases: [{
      title: 'Tasks', url: notion(databaseId), properties: columns,
      views: [tableId, boardId, galleryId].map(view),
      records: rowIds.map((_, index) => {
        const source = row(index);
        return { title: source.properties.Task.title[0].plain_text, url: source.url,
          properties: source.properties, markdown: '[Open workspace notes](' + notion(rootId) + ')' };
      }),
    }] }] };
}
