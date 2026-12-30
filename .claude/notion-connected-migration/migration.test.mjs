// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createNotionReader, createPluginReader } from './source.mjs';
import { databaseId, notionFixtureRequest, pluginFixture, rootId } from './database-fixture.mjs';
import { createBridge, migrationStatus, planMigration, pluginCapture, readJson, targetOf,
  transfer, withLock } from './transfer.mjs';

const root = '1'.repeat(32);
const child = '2'.repeat(32);
const outside = '3'.repeat(32);
const notion = (id) => 'https://app.notion.com/Example-' + id;
const target = targetOf({ target: {
  bridgeUrl: 'http://127.0.0.1:8786', webUrl: 'https://migration.example.invalid',
  bridgeAccountId: 'acc_fixture', workspaceId: 'workspace01', userId: 'migrationuser01', parentId: 'destination01',
} });
const json = (data, init) => Response.json(data, init);
const text = (plain_text, href) => ({ type: 'text', plain_text, href });
const block = (type, attrs, id = '4'.repeat(32)) => ({ type, id, [type]: attrs });
const allBodyRuns = (body) => body.flatMap(entry => [
  ...(entry.runs ?? []), ...allBodyRuns(entry.block?.body ?? []),
  ...allBodyRuns(entry.toggle ?? []), ...(entry.columns ?? []).flatMap(allBodyRuns),
]);

function nestedDatabaseFixture({ synced = false, foreign = false, duplicate = false } = {}) {
  const container = 'd'.repeat(32);
  const toggle = 'e'.repeat(32);
  const foreignBlock = 'f'.repeat(32);
  const routes = [];
  const children = (blocks) => json({ results: blocks, has_more: false });
  const database = { ...block('child_database', { title: 'Tasks' }, databaseId),
    parent: { type: 'block_id', block_id: container } };
  const outer = synced || duplicate ?
    block('synced_block', { synced_from: duplicate ? { type: 'block_id', block_id: foreignBlock } : null }, container) :
    block('toggle', {}, toggle);
  async function request(input, options) {
    const { pathname } = new URL(input);
    routes.push(pathname);
    if (pathname === '/v1/blocks/' + rootId + '/children')
      return children([{ ...outer, has_children: true }]);
    if (pathname === '/v1/blocks/' + toggle + '/children')
      return children([{ ...block('callout', {}, container), has_children: true }]);
    if (pathname === '/v1/blocks/' + container + '/children')
      return children([database]);
    if (pathname === '/v1/databases/' + databaseId) {
      const result = await notionFixtureRequest(input, options);
      return json({ ...await result.json(), parent: { type: 'block_id', block_id: foreign ? foreignBlock : container } });
    }
    return notionFixtureRequest(input, options);
  }
  return { request, routes, container, foreignBlock };
}

async function fixtureDirectory(t) {
  const output = await mkdtemp(join(tmpdir(), 'tsuzunowa-migration-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  return output;
}

function bridgeFixture({ interrupt = false, activeWorkspace = true, rejectCreate = false, databaseSupport = false } = {}) {
  let creates = 0;
  let patches = 0;
  const pages = new Map();
  const native = new Map();
  const bridge = createBridge(target, 'fixture-key', async (input, options) => {
    const url = new URL(input);
    assert.equal(url.origin, target.bridgeUrl);
    assert.equal(options.headers.Authorization, 'Bearer fixture-key');
    const [, , type, id, action] = url.pathname.split('/');
    if (type === 'health') return json({ ok: true, account_id: target.bridgeAccountId });
    if (type === 'workspaces') return json([
      { workspaceId: target.workspaceId, userId: target.userId, accountId: 'account01' },
      { workspaceId: 'workspace02', userId: 'migrationuser02', accountId: 'account01' },
    ]);
    if (type === 'users') return json([{ id: activeWorkspace ? target.userId : 'migrationuser02' }]);
    if (type === 'migration' && id === 'capabilities')
      return databaseSupport ? json({ database_nodes: 1 }) : json({}, { status: 404 });
    if (databaseSupport && type === 'migration' && id === 'nodes') {
      assert.equal(options.method, 'POST');
      assert(!native.has(action));
      const body = JSON.parse(options.body);
      const node = { id: action, type: body.kind, parentId: body.parent_id, name: body.name,
        ...body.settings, ...(body.kind === 'record' && { databaseId: body.parent_id }), serverRevision: 1 };
      native.set(action, { node, document: null });
      return json(node);
    }
    if (type === 'nodes' && native.has(id)) return json(native.get(id).node);
    if (databaseSupport && type === 'nodes' && options.method === 'GET' && id !== target.parentId && !pages.has(id))
      return json({}, { status: 404 });
    if (databaseSupport && type === 'records' && native.has(id)) {
      const item = native.get(id);
      if (options.method === 'PUT') {
        patches++;
        item.document = { content: JSON.parse(options.body).content, serverRevision: 1 };
      }
      return json({ record: item.node, document: item.document });
    }
    if (type === 'nodes' && action === 'pages' && options.method === 'POST') {
      if (rejectCreate) return json({}, { status: 403 });
      const body = JSON.parse(options.body);
      const page = { id: 'newpage' + String(++creates).padStart(3, '0'), name: body.name, type: 'page', parentId: id };
      pages.set(page.id, { page, document: null });
      if (interrupt && creates === 1) throw new Error('Response lost after create');
      return json(page);
    }
    if (type === 'nodes' && action === 'children')
      return json([...pages.values()].map(({ page }) => page).filter((page) => page.parentId === id));
    if (type === 'nodes' && id === target.parentId) return json({ id, type: 'page' });
    if (type === 'pages' && pages.has(id)) {
      const item = pages.get(id);
      if (options.method === 'PATCH') {
        const { name, content } = JSON.parse(options.body);
        patches++;
        item.page.name = name;
        item.document = { content, serverRevision: '1000000001' };
      }
      return json(item);
    }
    assert.fail('Unexpected Bridge call ' + url.pathname);
  });
  return { bridge, pages, native, counters: () => ({ creates, patches }), allowWrites: () => { rejectCreate = false; } };
}

test('connected Callouts keep a verified native database and row bodies through apply, verify and repeat', async (t) => {
  const fixture = nestedDatabaseFixture();
  const capture = pluginFixture();
  capture.pages[0].markdown = '<callout icon="💡" color="green_bg">\n<database url="https://www.notion.so/' + databaseId + '">Tasks</database>\n</callout>';
  for (const row of capture.pages[0].databases[0].records)
    row.markdown = '<callout color="blue_bg">\nRow body sentinel\n</callout>';
  for (const [mode, readPage] of [['api', createNotionReader('fixture', fixture)], ['plugin', createPluginReader(capture)]]) {
    const output = await fixtureDirectory(t), mock = bridgeFixture({ databaseSupport: true });
    const args = { output, root: rootId, target, mode, readPage, bridge: mock.bridge };
    const plan = await planMigration(args);
    assert.deepEqual([plan.databases, plan.records], [1, 4]);
    await transfer({ ...args, apply: true, allowDifferences: true });
    assert.equal((await transfer(args)).verified, 6);
    const receipt = await readJson(join(output, 'receipt.json'));
    const blocks = Object.values(mock.pages.get(receipt.pages[rootId].id).document.content.blocks);
    const container = blocks.find(b => b.attrs?.container);
    assert.equal(blocks.find(b => b.type === 'database').id, receipt.pages[databaseId].id);
    assert.equal(blocks.find(b => b.type === 'database').parentId, container.id);
    assert.equal([...mock.native.values()].filter(({ node }) => node.type === 'record').length, 4);
    for (const { node, document } of mock.native.values()) {
      if (node.type !== 'record') continue;
      assert.equal(node.parentId, receipt.pages[databaseId].id);
      assert(Object.keys(document.content.blocks).length);
      if (mode === 'plugin') assert(JSON.stringify(document.content).includes('Row body sentinel'));
    }
    const before = JSON.stringify([...mock.native]), writes = mock.counters();
    await transfer({ ...args, apply: true, allowDifferences: true });
    assert.equal((await transfer(args)).verified, 6);
    assert.equal(JSON.stringify([...mock.native]), before);
    assert.deepEqual(mock.counters(), writes);
  }
});

test('API and both saved Markdown versions retain Callout children, marks and native page IDs through replay', async (t) => {
  const outer = 'a'.repeat(32), inner = 'b'.repeat(32), quote = 'c'.repeat(32);
  const children = new Map([
    [root, [block('paragraph', { rich_text: [text('Before')] }),
      { ...block('callout', { icon: { type: 'emoji', emoji: '💡' }, color: 'yellow_background',
        rich_text: [text('Body')] }, outer), has_children: true },
      block('quote', { rich_text: [text('Ordinary quote')] }),
      block('paragraph', { rich_text: [text('After')] })]],
    [outer, [block('heading_2', { rich_text: [text('Heading')] }),
      block('bulleted_list_item', { rich_text: [text('List one')] }),
      block('bulleted_list_item', { rich_text: [text('List two')] }),
      { ...block('quote', { rich_text: [text('Nested quote')] }, quote), has_children: true },
      { ...block('callout', { icon: { type: 'emoji', emoji: '✨' }, color: 'blue', rich_text: [text('Inner')] }, inner), has_children: true },
      block('child_page', { title: 'Child' }, child)]],
    [quote, [block('paragraph', { rich_text: [text('Quote child')] })]],
    [inner, [block('paragraph', { rich_text: [{ ...text('Red'), annotations: { color: 'red', bold: true } }] })]],
    [child, [block('paragraph', { rich_text: [text('Child body')] })]],
  ]);
  const api = createNotionReader('fixture', { request: async (input) => {
    const { origin, pathname } = new URL(input);
    assert.equal(origin, 'https://api.notion.com');
    const [, , route, id] = pathname.split('/');
    if (route === 'pages') {
      assert([root, child].includes(id));
      return json({ object: 'page', id, url: notion(id), properties: { title: { type: 'title', title: [text(id === root ? 'Root' : 'Child')] } } });
    }
    assert.equal(route, 'blocks');
    assert(children.has(id), 'Only owned children may be read');
    return json({ results: children.get(id), has_more: false });
  } });
  const markdown = [
    'Body', '', '## Heading', '', '- List one', '- List two', '',
    '> Nested quote', '>', '> Quote child', '',
    '<callout icon="✨" color="blue">', 'Inner', '', '**Red**', '</callout>', '',
    '<page url="' + notion(child) + '">', 'Child', '</page>',
  ];
  const readers = [['api', api], ...[false, true].map(tabs => ['plugin', createPluginReader({ pages: [{
    url: notion(root), title: 'Root', children: [notion(child)], differences: [],
    markdown: ['Before', '', '<callout icon="💡" color="yellow_bg">',
      ...markdown.map(line => tabs && line ? '\t' + line : line), '</callout>', '', '> Ordinary quote', '', 'After'].join('\n'),
  }, { url: notion(child), title: 'Child', children: [], differences: [], markdown: 'Child body' }] })])];
  for (const [mode, readPage] of readers) {
    const output = await fixtureDirectory(t), mock = bridgeFixture();
    const args = { output, root, target, mode, readPage };
    const plan = await planMigration(args);
    assert.equal(plan.differences['block:callout'], undefined);
    await transfer({ ...args, bridge: mock.bridge, apply: true, allowDifferences: true });
    const result = await transfer({ ...args, bridge: mock.bridge });
    assert.equal(result.verified, 2);
    const receipt = await readJson(join(output, 'receipt.json'));
    const stored = mock.pages.get(receipt.pages[root].id).document.content;
    const blocks = Object.values(stored.blocks);
    const containers = blocks.filter(b => b.attrs?.container);
    assert.equal(containers.length, 2);
    const outer = containers.find(b => b.attrs.icon === '💡');
    assert.equal(outer.attrs.blockBackground, 'yellow');
    const inner = containers.find(b => b.attrs.icon === '✨');
    assert.equal(inner.parentId, outer.id);
    const colored = blocks.filter(b => b.parentId === inner.id).flatMap(b => b.content ?? []);
    assert.equal(colored[0].text, 'Inner');
    assert(colored[0].marks.some(m => m.type === 'color' && m.attrs.color === 'blue'));
    const childNode = stored.blocks[receipt.pages[child].id];
    assert.equal(childNode.type, 'page');
    assert.equal(childNode.parentId, outer.id);
    const list = blocks.find(b => b.type === 'bulletList');
    assert.equal(list.parentId, outer.id);
    assert.equal(blocks.filter(b => b.type === 'listItem' && b.parentId === list.id).length, 2);
    assert(blocks.some(b => b.type === 'blockquote' && !b.attrs?.container && b.parentId === outer.id));
    assert(blocks.some(b => b.content?.some(run => run.text === 'Before')));
    assert(blocks.some(b => b.content?.some(run => run.text === 'After')));
    if (mode === 'api') {
      const red = colored.find(run => run.text === 'Red');
      assert(red.marks.some(m => m.type === 'color' && m.attrs.color === 'red'));
      assert(red.marks.some(m => m.type === 'bold'));
    }
    const snapshot = JSON.stringify(stored);
    await planMigration({ ...args, readPage: () => assert.fail('A complete old plan must not be rewritten') });
    await transfer({ ...args, bridge: mock.bridge, apply: true, allowDifferences: true });
    assert.deepEqual(mock.counters(), { creates: 2, patches: 2 });
    assert.equal(JSON.stringify(mock.pages.get(receipt.pages[root].id).document.content), snapshot);
  }
});

test('Callout unsupported decoration and media leave safe content and differences without fetching secrets', async (t) => {
  const callout = 'a'.repeat(32), media = 'b'.repeat(32);
  const api = createNotionReader('fixture', { request: async (input) => {
    const { origin, pathname } = new URL(input);
    assert.equal(origin, 'https://api.notion.com', 'No external icon/media requests');
    if (pathname === '/v1/pages/' + root)
      return json({ object: 'page', id: root, properties: {} });
    if (pathname === '/v1/blocks/' + root + '/children')
      return json({ results: [{ ...block('callout', { rich_text: [text('Safe body')], color: 'future_color',
        icon: { type: 'external', external: { url: 'https://example.invalid/icon?signature=private-fixture' } } }, callout), has_children: true }], has_more: false });
    assert.equal(pathname, '/v1/blocks/' + callout + '/children');
    return json({ results: [block('image', { type: 'file', file: { url: 'https://example.invalid/image?X-Amz-Signature=private-fixture' }, caption: [text('Image caption')] }, media)], has_more: false });
  } });
  const plugin = createPluginReader({ pages: [{ url: notion(root), title: 'Root', children: [], differences: [],
    markdown: '<callout icon="https://example.invalid/icon?signature=private-fixture" color="future_color">\nSafe body\n\n![Image caption](https://example.invalid/image?X-Amz-Signature=private-fixture)\n</callout>' }] });
  for (const [mode, readPage] of [['api', api], ['plugin', plugin]]) {
    const output = await fixtureDirectory(t), mock = bridgeFixture();
    const plan = await planMigration({ output, root, target, mode, readPage });
    for (const code of ['callout-icon', 'callout-color', 'callout-attachment-unavailable']) assert.equal(plan.differences[code], 1);
    const source = await readFile(join(output, 'pages', root + '.json'), 'utf8');
    assert(!source.includes('private-fixture'));
    assert(source.includes('Safe body') && source.includes('Image caption'));
    await assert.rejects(transfer({ output, root, target, bridge: mock.bridge, apply: true }), /Review the plan differences/);
    assert.deepEqual(mock.counters(), { creates: 0, patches: 0 });
    await transfer({ output, root, target, bridge: mock.bridge, apply: true, allowDifferences: true });
    assert.equal((await transfer({ output, root, target, bridge: mock.bridge })).verified, 1);
    const report = await readJson(join(output, 'migration-report.verify.json'));
    assert(report.differences.some(entry => entry.code === 'callout-icon'));
    assert(!JSON.stringify(report).includes('private-fixture'));
  }
});

test('only unfinished pre-Callout caches are refreshed; complete old plans and receipts keep their original content', async (t) => {
  for (const mode of ['api', 'plugin']) {
    const output = await fixtureDirectory(t);
    const args = { output, root, target, mode };
    const oldPage = { title: 'Root', url: notion(root), children: [child],
      body: [{ runs: [{ text: 'Old flattened body' }] }],
      differences: [mode === 'api' ? 'block:callout' : 'markdown:html'] };
    await assert.rejects(planMigration({ ...args, readPage: async id => {
      if (id === child) throw new Error('Original collection interrupted');
      return oldPage;
    } }), /collection interrupted/);
    const started = await readJson(join(output, 'source.json'));
    const updated = { ...oldPage, differences: [], apiTreeVersion: 4, pluginTreeVersion: 1,
      body: [{ block: { type: 'blockquote', attrs: { container: true, icon: '💡', blockBackground: null }, body: oldPage.body } }] };
    const read = [];
    await planMigration({ ...args, readPage: async id => {
      read.push(id);
      return id === root ? updated : { title: 'Child', url: notion(child), children: [], body: [], differences: [] };
    } });
    assert.deepEqual(read, [root, child]);
    assert.equal((await readJson(join(output, 'source.json'))).runId, started.runId);
    const complete = await readFile(join(output, 'plan.json'), 'utf8');
    const mock = bridgeFixture();
    await transfer({ ...args, bridge: mock.bridge, apply: true });
    await planMigration({ ...args, readPage: () => assert.fail('A complete plan is immutable') });
    assert.equal(await readFile(join(output, 'plan.json'), 'utf8'), complete);
    await transfer({ ...args, bridge: mock.bridge, apply: true });
    assert.deepEqual(mock.counters(), { creates: 2, patches: 2 });

    const legacyOutput = await fixtureDirectory(t);
    await planMigration({ ...args, output: legacyOutput, readPage: async id => id === root ? oldPage :
      { title: 'Child', url: notion(child), children: [], body: [], differences: [] } });
    const oldSnapshot = await readFile(join(legacyOutput, 'pages', root + '.json'), 'utf8');
    await planMigration({ ...args, output: legacyOutput, readPage: () => assert.fail('Do not rewrite legacy completed plans') });
    assert.equal(await readFile(join(legacyOutput, 'pages', root + '.json'), 'utf8'), oldSnapshot);
  }
});

test('Callout explicit empty paragraphs retain order and brown ink/highlight is kept', async (t) => {
  const containerId = 'a'.repeat(32);
  const api = createNotionReader('fixture', { request: async input => {
    const path = new URL(input).pathname;
    if (path === '/v1/pages/' + root) return json({ object: 'page', id: root, properties: {} });
    if (path === '/v1/blocks/' + root + '/children')
      return json({ results: [{ ...block('callout', { color: 'brown_background', rich_text: [] }, containerId), has_children: true }], has_more: false });
    assert.equal(path, '/v1/blocks/' + containerId + '/children');
    return json({ results: [block('paragraph', { rich_text: [] }), block('paragraph', { rich_text: [] }),
      block('paragraph', { rich_text: [
        { ...text('Brown text'), annotations: { color: 'brown' } },
        { ...text('Brown highlight'), annotations: { color: 'brown_background' } },
      ] }), block('paragraph', { rich_text: [] })], has_more: false });
  } });
  const plugin = createPluginReader({ pages: [{ title: 'Root', url: notion(root), children: [], differences: [],
    markdown: '<callout color="brown_bg">\n<p/>\n<p/>\nText\n\n<callout color="brown">\nBrown text\n</callout>\n<p/>\n</callout>' }] });
  for (const [mode, readPage] of [['api', api], ['plugin', plugin]]) {
    const output = await fixtureDirectory(t), mock = bridgeFixture();
    const args = { output, root, target, mode, readPage, bridge: mock.bridge };
    const plan = await planMigration(args);
    assert.equal(plan.differences['callout-color'], undefined);
    const source = await readJson(join(output, 'pages', root + '.json'));
    const outer = source.body[0].block;
    assert.equal(outer.attrs.blockBackground, 'brown');
    assert.deepEqual(outer.body.slice(0, 2), [{ runs: [] }, { runs: [] }]);
    assert.deepEqual(outer.body.at(-1), { runs: [] });
    assert(JSON.stringify(source.body).includes('"color":"brown"'));
    assert.equal(JSON.stringify(source.body).includes('"highlight":"brown"'), mode === 'api');
    await transfer({ ...args, apply: true, allowDifferences: true });
    assert.equal((await transfer(args)).verified, 1);
    const blocks = [...mock.pages.values()][0].document.content.blocks;
    const container = Object.values(blocks).find(b => b.attrs?.container);
    const children = Object.values(blocks).filter(b => b.parentId === container.id).sort((a, b) => a.index < b.index ? -1 : 1);
    assert.deepEqual(children.slice(0, 2).map(b => [b.type, b.content]), [['paragraph', []], ['paragraph', []]]);
    assert.deepEqual([children.at(-1).type, children.at(-1).content], ['paragraph', []]);
  }
});

test('inherited Callout colors never add incompatible marks to inline code in API or saved Markdown', async (t) => {
  const api = createNotionReader('fixture', { request: async input => {
    const path = new URL(input).pathname;
    if (path === '/v1/pages/' + root) return json({ object: 'page', id: root, properties: {} });
    assert.equal(path, '/v1/blocks/' + root + '/children');
    return json({ results: [block('callout', { color: 'red', rich_text: [
      text('Body '), { ...text('const x = 1;'), annotations: { code: true, bold: true, color: 'red' } },
    ] })], has_more: false });
  } });
  const plugin = createPluginReader({ pages: [{ title: 'Root', url: notion(root), children: [], differences: [],
    markdown: '<callout color="red">\nBody `const x = 1;`\n</callout>' }] });
  for (const [mode, readPage] of [['api', api], ['plugin', plugin]]) {
    const output = await fixtureDirectory(t), mock = bridgeFixture();
    const args = { output, root, target, mode, readPage, bridge: mock.bridge };
    await planMigration(args);
    await transfer({ ...args, apply: true, allowDifferences: true });
    assert.equal((await transfer(args)).verified, 1);
    const runs = [...mock.pages.values()].flatMap(({ document }) => Object.values(document.content.blocks).flatMap(b => b.content ?? []));
    assert.deepEqual(runs.find(run => run.text === 'const x = 1;').marks, [{ type: 'code' }]);
    assert(runs.find(run => run.text.startsWith('Body')).marks.some(m => m.type === 'color' && m.attrs.color === 'red'));
  }
});

test('linked inline code keeps safe external and resolved internal references while unsafe URLs remain absent', async (t) => {
  const api = createNotionReader('fixture', { request: async input => {
    const [, , route, id] = new URL(input).pathname.split('/');
    assert([root, child].includes(id), 'No external source fetch');
    if (route === 'pages') return json({ object: 'page', id, properties: {} });
    return json({ results: id === root ? [block('callout', { color: 'red', rich_text: [
      ...[['External', 'https://example.com/target'], ['Internal', notion(child)],
        ['Relative', '/' + child], ['SignedRelative', '/' + child + '?signature=private-fixture'],
        ['Unsafe', 'javascript:alert(1)'], ['Signed', 'https://example.invalid/file?signature=private-fixture'],
        ['Plain', undefined]].map(([label, href]) => ({ ...text(label, href), annotations: { code: true } })),
      { type: 'mention', plain_text: 'Mention', mention: { type: 'page', page: { id: child } }, annotations: { code: true } },
    ] }), block('child_page', { title: 'Child' }, child)] : [], has_more: false });
  } });
  const plugin = createPluginReader({ pages: [{ title: 'Root', url: notion(root), children: [notion(child)], differences: [],
    markdown: '<callout color="red">\n[`External`](https://example.com/target) [`Internal`](' + notion(child) + ') [`Relative`](/' + child + ') [`SignedRelative`](/' + child + '?signature=private-fixture) [`Unsafe`](javascript:alert(1)) [`Signed`](https://example.invalid/file?signature=private-fixture) `Plain` <mention url="' + notion(child) + '">`Mention`</mention>\n</callout>' },
  { title: 'Child', url: notion(child), children: [], differences: [], markdown: '' }] });
  for (const [mode, readPage] of [['api', api], ['plugin', plugin]]) {
    const output = await fixtureDirectory(t), mock = bridgeFixture();
    const args = { output, root, target, mode, readPage, bridge: mock.bridge };
    const plan = await planMigration(args);
    assert.equal(plan.differences['inline-format'], 1);
    assert.equal(plan.differences['unusable-link'], 1);
    await transfer({ ...args, apply: true, allowDifferences: true });
    assert.equal((await transfer(args)).verified, 2);
    const receipt = await readJson(join(output, 'receipt.json'));
    const content = mock.pages.get(receipt.pages[root].id).document.content;
    const runs = Object.values(content.blocks).flatMap(b => b.content ?? []);
    for (const [label, href] of [['External', 'https://example.com/target'], ['Internal', receipt.pages[child].destinationUrl], ['Mention', receipt.pages[child].destinationUrl], ['Relative', receipt.pages[child].destinationUrl]]) {
      const run = runs.find(run => run.text === label);
      assert.equal(run.marks.find(mark => mark.type === 'link').attrs.href, href);
      assert(!run.marks.some(mark => mark.type === 'code'));
    }
    assert.deepEqual(runs.find(run => run.text === 'Plain').marks, [{ type: 'code' }]);
    for (const label of ['Unsafe', 'Signed', 'SignedRelative']) assert.deepEqual(runs.find(run => run.text === label).marks, [{ type: 'code' }]);
    assert(!JSON.stringify(content).includes('private-fixture'));
    assert(!(await readFile(join(output, 'pages', root + '.json'), 'utf8')).includes('private-fixture'));
    assert(!(await readFile(join(output, 'migration-report.verify.json'), 'utf8')).includes('private-fixture'));
    assert(!JSON.stringify(content).includes('javascript:'));
  }
});

test('API and plugin migrations read, save and verify Notion columns in order', async (t) => {
  const list = 'a'.repeat(32);
  const left = 'b'.repeat(32);
  const right = 'c'.repeat(32);
  const third = 'd'.repeat(32);
  const children = new Map([
    [root, [
      block('paragraph', { rich_text: [text('Before')] }),
      { ...block('column_list', {}, list), has_children: true },
      block('paragraph', { rich_text: [text('After')] }),
    ]],
    [list, [left, right, third].map((id) => block('column', {}, id))],
    [left, [
      block('heading_2', { rich_text: [text('First heading')] }),
      block('paragraph', { rich_text: [text('First body')] }),
    ]],
    [right, []],
    [third, [block('paragraph', { rich_text: [text('Back to this page', notion(root))] })]],
  ]);
  const readPage = createNotionReader('fixture', {
    async request(input) {
      const { pathname } = new URL(input);
      if (pathname === '/v1/pages/' + root)
        return json({ object: 'page', id: root, url: notion(root), properties: { title: { type: 'title', title: [text('Columns')] } } });
      const [, , blocks, id, action] = pathname.split('/');
      assert(blocks === 'blocks' && action === 'children' && children.has(id));
      return json({ results: children.get(id), has_more: false });
    },
  });
  const plugin = createPluginReader({ pages: [{
    url: notion(root), title: 'Columns', children: [], differences: [],
    markdown: [
      'Before', '<columns>',
      '\t<column>', '\t\t## First heading', '', '\t\tFirst body', '\t</column>',
      '\t<column>', '\t</column>',
      '\t<column>', '\t\t[Back to this page](' + notion(root) + ')', '\t</column>',
      '</columns>', 'After',
    ].join('\n'),
  }] });
  for (const [mode, reader] of [['api', readPage], ['plugin', plugin]]) {
    const output = await fixtureDirectory(t);
    const { bridge, pages } = bridgeFixture();
    const plan = await planMigration({ output, root, target, mode, readPage: reader });
    assert.deepEqual(plan.differences, {});
    assert.equal(plan.insideLinks, 1);
    await transfer({ output, root, target, bridge, apply: true });
    await transfer({ output, root, target, bridge });
    const stored = pages.values().next().value;
    const sorted = (parentId) => Object.values(stored.document.content.blocks)
      .filter((part) => part.parentId === parentId)
      .sort((a, b) => a.index < b.index ? -1 : 1);
    const [first, layout, last] = sorted(stored.page.id);
    assert.equal(first.content[0].text, 'Before');
    assert.equal(layout.type, 'columnList');
    assert.equal(last.content[0].text, 'After');
    const columns = sorted(layout.id);
    assert.deepEqual(columns.map(({ type }) => type), ['column', 'column', 'column']);
    assert.deepEqual(columns.map(({ id }) => sorted(id).map((item) => item.content[0]?.text)),
      [['First heading', 'First body'], [undefined], ['Back to this page']]);
    const link = sorted(columns[2].id)[0].content[0].marks[0];
    assert.equal(link.attrs.href, target.webUrl + '/' + target.workspaceId + '/' + stored.page.id);
  }
});

test('API and both connector Markdown formats save and verify toggle headings with nested content and rewritten links', async (t) => {
  const outer = 'a'.repeat(32);
  const inner = 'b'.repeat(32);
  const children = new Map([
    [root, [
      { ...block('heading_1', { rich_text: [text('Outer')], is_toggleable: true }, outer), has_children: true },
      block('paragraph', { rich_text: [text('After')] }),
    ]],
    [outer, [
      block('paragraph', { rich_text: [text('Body', notion(root))] }),
      { ...block('heading_3', { rich_text: [text('Inner')], is_toggleable: true }, inner), has_children: true },
    ]],
    [inner, [block('paragraph', { rich_text: [text('Nested')] })]],
  ]);
  const api = createNotionReader('fixture', {
    async request(input) {
      const { pathname } = new URL(input);
      if (pathname === '/v1/pages/' + root)
        return json({ object: 'page', id: root, url: notion(root), properties: { title: { type: 'title', title: [text('Toggles')] } } });
      const [, , kind, id, action] = pathname.split('/');
      assert(kind === 'blocks' && action === 'children' && children.has(id));
      return json({ results: children.get(id), has_more: false });
    },
  });
  const plugin = (markdown) => createPluginReader({ pages: [{
    url: notion(root), title: 'Toggles', children: [], differences: [], markdown,
  }] });
  const legacy = plugin('# Outer {toggle="true"}\n\t[Body](' + notion(root) + ')\n\t### Inner {toggle="true"}\n\t\tNested\n\nAfter');
  const current = plugin('<toggle heading="h1">\nOuter\n\n[Body](' + notion(root) + ')\n\n<toggle heading="h3">\nInner\n\nNested\n</toggle>\n</toggle>\n\nAfter');
  for (const [mode, reader] of [['api', api], ['plugin', legacy], ['plugin', current]]) {
    const output = await fixtureDirectory(t);
    const { bridge, pages, counters } = bridgeFixture();
    const plan = await planMigration({ output, root, target, mode, readPage: reader });
    assert.deepEqual(plan.differences, {});
    assert.equal(plan.insideLinks, 1);
    await transfer({ output, root, target, bridge, apply: true });
    await transfer({ output, root, target, bridge });
    const stored = pages.values().next().value;
    const sorted = (parentId) => Object.values(stored.document.content.blocks)
      .filter((part) => part.parentId === parentId)
      .sort((a, b) => a.index < b.index ? -1 : 1);
    const [heading, after] = sorted(stored.page.id);
    assert.equal(heading.type, 'toggle');
    assert.equal(heading.attrs.headingLevel, 1);
    assert.equal(after.content[0].text, 'After');
    const [summary, body, nested] = sorted(heading.id);
    assert.equal(summary.type, 'paragraph');
    assert.equal(summary.content[0].text, 'Outer');
    assert.equal(body.content[0].marks[0].attrs.href, target.webUrl + '/' + target.workspaceId + '/' + stored.page.id);
    assert.equal(nested.attrs.headingLevel, 3);
    assert.deepEqual(sorted(nested.id).map((block) => block.content[0].text), ['Inner', 'Nested']);
    const before = counters();
    await transfer({ output, root, target, bridge, apply: true });
    assert.deepEqual(counters(), before);
  }
});

test('current Notion connector Markdown preserves columns and a native child inside the first column', async (t) => {
  const snapshot = { pages: [
    { url: notion(root), title: 'Root', children: [notion(child)], differences: [],
      markdown: [
        '<columns>', '<column ratio="50">', '## Left', '',
        '<page url="' + notion(child) + '">', 'Interview', '</page>', '</column>',
        '<column ratio="50">', '## Right', '', 'Right body', '</column>', '</columns>',
        '', 'After the columns',
      ].join('\n') },
    { url: notion(child), title: 'Interview', children: [], differences: [], markdown: 'Child body' },
  ] };
  const output = await fixtureDirectory(t);
  const readPage = createPluginReader(snapshot);
  const plan = await planMigration({ output, root, target, mode: 'plugin', readPage });
  assert.equal(plan.insideLinks, 1);
  assert.deepEqual(plan.differences, {});
  const { bridge, pages } = bridgeFixture();
  await transfer({ output, root, target, bridge, apply: true });
  await transfer({ output, root, target, bridge });
  const parent = [...pages.values()].find(({ page }) => page.name === 'Root');
  const interview = [...pages.values()].find(({ page }) => page.name === 'Interview');
  assert.equal(interview.page.parentId, parent.page.id);
  const blocks = Object.values(parent.document.content.blocks);
  const layout = blocks.find(({ type }) => type === 'columnList');
  const left = blocks.filter(({ parentId }) => parentId === layout.id)
    .sort((a, b) => a.index < b.index ? -1 : 1)[0];
  const nestedLink = blocks.find(({ parentId, content }) => parentId === left.id && content[0].text === 'Interview');
  assert.equal(nestedLink.content[0].marks[0].attrs.href,
    target.webUrl + '/' + target.workspaceId + '/' + interview.page.id);
});

test('API and plugin carry typed records and view settings, and record each unsupported setting', async (t) => {
  const api = createNotionReader('fixture', { request: notionFixtureRequest });
  const plugin = createPluginReader(pluginFixture());
  for (const [mode, readPage] of [['api', api], ['plugin', plugin]]) {
    const output = await fixtureDirectory(t);
    const plan = await planMigration({ output, root: rootId, target, mode, readPage });
    assert.deepEqual([plan.pages, plan.databases, plan.records, plan.views, plan.insideLinks], [1, 1, 4, 3, 5]);
    const database = await readJson(join(output, 'pages', databaseId + '.json'));
    const [table, board, gallery] = database.database.views.map((view) => view.settings);
    assert.equal(gallery.layout, 'gallery');
    const fields = Object.values(database.database.settings.fields);
    const idOf = (name) => fields.find((field) => field.name === name).id;
    assert.equal(board.groupBy, idOf('Status'));
    assert.equal(table.fields[idOf('Archived')].display, false);
    assert.deepEqual(Object.values(table.sorts).map(({ fieldId, direction }) => [fieldId, direction]),
      [[idOf('Priority'), 'desc'], ['name', 'asc']]);
    assert.deepEqual(table.filters[idOf('Archived')].operator, 'is_false');
    assert.equal(board.filters[idOf('Status')].value.length, 1);
    assert.deepEqual(database.details, [
      { code: 'database-field-type', setting: 'Formula (formula)' },
      { code: 'view-group', setting: 'secondary group', view: 'By status', approximate: true },
      { code: 'view-presentation', setting: 'cover source was not supplied', view: 'Covers', approximate: true },
    ]);
    const oldBridge = bridgeFixture();
    await assert.rejects(transfer({ output, root: rootId, target, bridge: oldBridge.bridge,
      apply: true, allowDifferences: true }), /Bridge with database migration support/);
    assert.deepEqual(oldBridge.counters(), { creates: 0, patches: 0 });
  }
  const output = await fixtureDirectory(t);
  const onlyDatabase = await planMigration({ output, root: databaseId, rootKind: 'database',
    target, mode: 'api', readPage: api });
  assert.deepEqual([onlyDatabase.pages, onlyDatabase.databases, onlyDatabase.records], [0, 1, 4]);
});

test('owned databases inside a nested callout or original synced block can be planned', async (t) => {
  for (const synced of [false, true]) {
    const output = await fixtureDirectory(t);
    const fixture = nestedDatabaseFixture({ synced });
    const plan = await planMigration({ output, root: rootId, target, mode: 'api',
      readPage: createNotionReader('fixture', fixture) });
    assert.deepEqual([plan.pages, plan.databases, plan.records, plan.views, plan.insideLinks], [1, 1, 4, 3, 5]);
    const saved = await readJson(join(output, 'plan.json'));
    assert.equal(saved.inventory.find(({ id }) => id === databaseId).parent, rootId);
    if (synced) assert.equal(plan.differences['block:synced_block'], 1);
    else {
      assert.equal(plan.differences['block:callout'], undefined);
      const page = await readJson(join(output, 'pages', rootId + '.json'));
      const container = page.body[0].block;
      assert.equal(container.attrs.container, true);
      assert.deepEqual(container.body[0].node, { id: databaseId, kind: 'database', title: 'Tasks' });
    }
  }
});

test('resume refreshes a cached page from a pre-fix interrupted database plan', async (t) => {
  const output = await fixtureDirectory(t);
  const fixture = nestedDatabaseFixture();
  const current = createNotionReader('fixture', fixture);
  const previous = async (id, entry) => {
    if (entry.kind === 'database') throw new Error('Old planner stopped at the database');
    const page = await current(id, entry);
    delete page.apiTreeVersion;
    for (const entity of page.entities ?? []) delete entity.sourceBlockId;
    return page;
  };
  const args = { output, root: rootId, target, mode: 'api' };
  await assert.rejects(planMigration({ ...args, readPage: previous }), /Old planner stopped/);
  const { runId } = await readJson(join(output, 'source.json'));
  const plan = await planMigration({ ...args, readPage: current });
  assert.deepEqual([plan.databases, plan.records, plan.views], [1, 4, 3]);
  assert.equal((await readJson(join(output, 'plan.json'))).runId, runId);
  assert.equal(fixture.routes.filter((path) => path === '/v1/pages/' + rootId).length, 2);
});

test('nested migration stops before querying a database with a mismatched parent', async (t) => {
  const output = await fixtureDirectory(t);
  const fixture = nestedDatabaseFixture({ foreign: true });
  await assert.rejects(planMigration({ output, root: rootId, target, mode: 'api',
    readPage: createNotionReader('fixture', fixture) }), /outside its planned parent/);
  assert(!fixture.routes.some((path) => path.startsWith('/v1/data_sources/')));
  await assert.rejects(readFile(join(output, 'plan.json')), { code: 'ENOENT' });
});

test('references to synced blocks do not extend the API migration', async (t) => {
  const output = await fixtureDirectory(t);
  const fixture = nestedDatabaseFixture({ duplicate: true });
  const plan = await planMigration({ output, root: rootId, target, mode: 'api',
    readPage: createNotionReader('fixture', fixture) });
  assert.deepEqual(plan.differences, { 'block:synced_block': 1 });
  assert(!fixture.routes.some((path) => path.includes(fixture.container) || path.includes(fixture.foreignBlock)));
  assert.equal(plan.databases, undefined);
});

test('a linked database stays a Notion link, even if Notion lists its block as a child database', async (t) => {
  const output = await fixtureDirectory(t);
  const linkedDatabase = 'b'.repeat(32);
  const outsideSource = 'c'.repeat(32);
  const fixture = nestedDatabaseFixture();
  const request = async (input, options) => {
    const { pathname } = new URL(input);
    if (pathname === '/v1/blocks/' + rootId + '/children') {
      const original = await fixture.request(input, options).then((r) => r.json());
      original.results.push(block('child_database', { title: 'Linked view' }, linkedDatabase));
      return json(original);
    }
    if (pathname === '/v1/databases/' + linkedDatabase)
      return json({ object: 'database', id: linkedDatabase, url: notion(linkedDatabase),
        parent: { type: 'page_id', page_id: rootId }, data_sources: [{ id: outsideSource }] });
    if (pathname === '/v1/data_sources/' + outsideSource)
      return json({ object: 'data_source', id: outsideSource, parent: { type: 'database_id', database_id: outside } });
    assert(!pathname.includes(outsideSource) && !pathname.includes(linkedDatabase),
      'The planner must not follow the contents or views of the linked database');
    return fixture.request(input, options);
  };
  const plan = await planMigration({ output, root: rootId, target, mode: 'api',
    readPage: createNotionReader('fixture', { request }) });
  assert.deepEqual([plan.databases, plan.records, plan.outsideLinks], [1, 4, 1]);
  assert.equal(plan.differences['linked-database'], 1);
  const page = await readJson(join(output, 'pages', rootId + '.json'));
  assert.deepEqual(page.details, [{ code: 'linked-database', setting: 'Linked view' }]);
  assert(allBodyRuns(page.body).some(({ href }) => href === notion(linkedDatabase)));
});

test('a page plan lists each database with no data sources and continues with its healthy sibling', async (t) => {
  const output = await fixtureDirectory(t);
  const unavailableIds = ['b'.repeat(32), 'c'.repeat(32)];
  const fixture = nestedDatabaseFixture();
  let includeHealthyDatabase = true;
  async function request(input, options) {
    const { pathname, searchParams } = new URL(input);
    if (pathname === '/v1/blocks/' + fixture.container + '/children') {
      const original = await fixture.request(input, options).then((response) => response.json());
      const unavailable = unavailableIds.map((id) => block('child_database', { title: 'Untitled' }, id));
      original.results = includeHealthyDatabase ? [...unavailable, ...original.results] : unavailable;
      return json(original);
    }
    const id = unavailableIds.find((id) => pathname === '/v1/databases/' + id);
    if (id)
      return json({ object: 'database', id, url: notion(id), parent: { type: 'block_id', block_id: fixture.container },
        data_sources: [] });
    assert(!unavailableIds.some((id) => pathname.includes(id) || searchParams.get('database_id') === id),
      'Skipped databases must not be queried for contents or views');
    return fixture.request(input, options);
  }
  const readPage = createNotionReader('fixture', { request });
  const args = { output, root: rootId, target };
  const plan = await planMigration({ ...args, mode: 'api', readPage });
  assert.deepEqual([plan.databases, plan.records, plan.views, plan.outsideLinks, plan.unavailableDatabases],
    [1, 4, 3, 2, 2]);
  assert.equal(plan.differences['database-source-unavailable'], 1);
  const expected = unavailableIds.map((id) => ({
    id, parentId: rootId, sourceBlockId: fixture.container, title: 'Untitled',
    sourceUrl: notion(id), reason: 'empty-data-sources',
  }));
  const saved = await readJson(join(output, 'plan.json'));
  assert.deepEqual(saved.unavailableDatabases, expected);
  const preview = await readJson(join(output, 'migration-report.plan.json'));
  assert.equal(preview.schemaVersion, 1);
  assert.equal(preview.mode, 'api');
  assert.equal(preview.status, 'planned');
  assert.equal(preview.differenceCounts['database-source-unavailable'], 2);
  assert.deepEqual(preview.differences.filter(({ code }) => code === 'database-source-unavailable')
    .map(({ source }) => source.id), unavailableIds);
  assert(!saved.inventory.some(({ id }) => unavailableIds.includes(id)));
  const page = await readJson(join(output, 'pages', rootId + '.json'));
  for (const { sourceUrl } of expected)
    assert(allBodyRuns(page.body).some(({ href }) => href === sourceUrl));
  const status = await migrationStatus(args);
  assert.equal(status.phase, 'ready-to-apply');
  assert.equal(status.unavailableDatabases, 2);
  await assert.rejects(transfer({ ...args, apply: true, bridge: () => assert.fail('Unexpected Bridge call') }),
    /Review the plan differences/);
  await assert.rejects(planMigration({ ...args, output: await fixtureDirectory(t), root: unavailableIds[0],
    rootKind: 'database', mode: 'api', readPage }), /selected database has no accessible data source/i);

  includeHealthyDatabase = false;
  const mock = bridgeFixture();
  const withoutHealthy = { ...args, output: await fixtureDirectory(t), bridge: mock.bridge };
  const pageOnly = await planMigration({ ...withoutHealthy, mode: 'api', readPage });
  assert.deepEqual([pageOnly.databases, pageOnly.records, pageOnly.views, pageOnly.unavailableDatabases], [0, 0, 0, 2]);
  await transfer({ ...withoutHealthy, apply: true, allowDifferences: true });
  assert.equal((await transfer({ ...withoutHealthy, apply: false })).verified, 1);
  assert.deepEqual(mock.counters(), { creates: 1, patches: 1 });
  const [{ document }] = mock.pages.values();
  const hrefs = Object.values(document.content.blocks).flatMap(({ content }) =>
    (content ?? []).flatMap(({ marks }) => (marks ?? []).filter(({ type }) => type === 'link').map(({ attrs }) => attrs.href)));
  assert.deepEqual(hrefs, unavailableIds.map(notion));
  const ledger = await readJson(join(withoutHealthy.output, 'migration-ledger.json'));
  const report = await readJson(join(withoutHealthy.output, 'migration-report.verify.json'));
  assert.equal(report.status, 'verified');
  assert.equal(report.differenceCounts['database-source-unavailable'], 2);
  assert.deepEqual(report.differences.filter(({ code }) => code === 'database-source-unavailable')
    .map(({ source, destination }) => [source.id, destination]),
    unavailableIds.map((id) => [id, undefined]));
  assert.deepEqual(ledger.filter(({ kind }) => kind === 'database'), expected.map(({ id, title, sourceUrl, reason }) => ({
    kind: 'database', sourceId: id, title, sourceUrl, destinationUrl: null, fidelity: 'differences',
    reasons: ['database-source-unavailable'],
    details: [{ code: 'database-source-unavailable', setting: reason }],
  })));
});

test('actual Notion MCP state uses property names and retains board rules', async (t) => {
  const output = await fixtureDirectory(t);
  const sourceUrl = 'collection://' + 'b'.repeat(32);
  const snapshot = { pages: [{
    url: notion(root), title: 'Parent', children: [], differences: [], markdown: '',
    databases: [{ url: notion(databaseId), title: 'Tasks', mcp: {
      dataSource: { url: sourceUrl, schema: {
        Task: { type: 'title' }, Archived: { type: 'checkbox' },
        Priority: { type: 'number' }, Status: { type: 'select', options: [{ name: 'Done', color: 'green' }] },
      } },
      views: [{ url: 'view://' + 'e'.repeat(32), state: {
        name: 'Status board', type: 'board', dataSourceUrl: sourceUrl, displayProperties: ['Task', 'Status'],
        groupBy: { property: 'Status', propertyType: 'select', sort: { type: 'manual' } },
        subGroupBy: { property: 'Priority', propertyType: 'number' },
        advancedFilter: { type: 'group', operator: 'and', filters: [
          { type: 'property', property: 'Archived', propertyType: 'checkbox',
            operator: 'checkbox_is_not', value: { type: 'exact', value: true } },
          { type: 'property', property: 'Status', propertyType: 'select',
            operator: 'enum_is', value: { type: 'exact', value: 'Done' } },
        ] },
        sorts: [{ property: 'Priority', direction: 'descending' }],
      } }],
      rows: { has_more: false, results: [{ url: notion(outside), Task: 'Example',
        Status: 'Done', Priority: 10, Archived: '__NO__' }] },
      recordMarkdown: { [notion(outside)]: 'Example body' },
    } }],
  }] };
  const input = createPluginReader(snapshot);
  const plan = await planMigration({ output, root, target, mode: 'plugin', readPage: input });
  assert.deepEqual([plan.databases, plan.records, plan.views], [1, 1, 1]);
  const page = await readJson(join(output, 'pages', databaseId + '.json'));
  const settings = page.database.views[0].settings;
  assert.equal(settings.layout, 'board');
  assert.equal(page.database.settings.fields[settings.groupBy].name, 'Status');
  assert.deepEqual(Object.values(settings.filters).map(({ operator }) => operator).sort(), ['is_false', 'is_in']);
  assert.deepEqual(page.details, [{ code: 'view-group', setting: 'secondary group', view: 'Status board', approximate: true }]);
  snapshot.pages[0].databases[0].mcp.rows.has_more = true;
  assert.throws(() => createPluginReader(snapshot), /complete row list/);
});

test('current MCP status groups, text fields, JSON tags and inline marks survive planning', async (t) => {
  const output = await fixtureDirectory(t);
  const sourceUrl = 'collection://' + 'b'.repeat(32);
  const snapshot = { pages: [{
    url: notion(root), title: 'Parent', children: [], differences: [],
    markdown: 'A <b>bold <i>nested</i></b> and <u>underlined</u> phrase.',
    databases: [{ url: notion(databaseId), title: 'Tasks', mcp: {
      dataSource: { url: sourceUrl, schema: {
        Task: { type: 'title' }, Notes: { type: 'text' },
        Status: { type: 'status', groups: {
          complete: [{ name: 'Done', color: 'green' }],
          to_do: [{ name: 'Ready', color: 'gray' }],
          in_progress: [{ name: 'Working', color: 'blue' }],
        } },
        Tags: { type: 'multi_select', options: [{ name: 'A', color: 'red' }, { name: 'B', color: 'blue' }] },
      } },
      views: [{ url: 'view://' + 'e'.repeat(32), state: {
        name: 'Board', type: 'board', dataSourceUrl: sourceUrl, displayProperties: ['Task', 'Status', 'Notes', 'Tags'],
        groupBy: { property: 'Status', propertyType: 'status', groupBy: 'option', sort: { type: 'manual' } },
        advancedFilter: { type: 'property', property: 'Status', propertyType: 'status',
          operator: 'status_is', value: { type: 'is_option', value: 'Done' } },
      } }],
      rows: { has_more: false, results: [{
        url: notion(outside), Task: 'Example', Status: 'Done', Notes: 'Plain text', Tags: '["A","B"]',
      }] },
      recordMarkdown: { [notion(outside)]: 'Example body' },
    } }],
  }] };
  const args = { output, root, target, mode: 'plugin' };
  const plan = await planMigration({ ...args, readPage: createPluginReader(snapshot) });
  assert.deepEqual(plan.differences, {});
  const parent = await readJson(join(output, 'pages', root + '.json'));
  const nested = parent.body[0].runs.find(({ text }) => text === 'nested');
  assert.deepEqual(nested.marks, ['bold', 'italic']);
  assert.deepEqual(parent.body[0].runs.find(({ text }) => text === 'underlined').marks, ['underline']);
  const database = await readJson(join(output, 'pages', databaseId + '.json'));
  const fields = Object.fromEntries(Object.values(database.database.settings.fields).map((field) => [field.name, field]));
  assert.deepEqual(Object.values(fields.Status.options).map(({ name }) => name), ['Ready', 'Working', 'Done']);
  const done = Object.values(fields.Status.options).find(({ name }) => name === 'Done');
  const settings = database.database.views[0].settings;
  assert.equal(settings.groupBy, fields.Status.id);
  assert.deepEqual(settings.filters[fields.Status.id].value, [done.id]);
  const row = await readJson(join(output, 'pages', outside + '.json'));
  assert.equal(row.record[fields.Status.id].value, done.id);
  assert.equal(row.record[fields.Notes.id].value, 'Plain text');
  assert.deepEqual(row.record[fields.Tags.id].value, Object.values(fields.Tags.options).map(({ id }) => id));

  snapshot.pages[0].databases[0].mcp.rows.results[0].Tags = '["A",null]';
  const invalid = await planMigration({ ...args, output: await fixtureDirectory(t), readPage: createPluginReader(snapshot) });
  assert.equal(invalid.differences['record-field-value'], 1);
});

test('a date range found while listing rows keeps its last day, also after a resume', async () => {
  const term = { id: 'term', name: 'Term', type: 'date', date: {} };
  const value = { id: 'term', type: 'date', date: { start: '2026-01-05', end: '2026-01-09', time_zone: null } };
  const request = async (input, options) => {
    const response = await notionFixtureRequest(input, options);
    const { pathname } = new URL(input);
    const data = await response.json();
    if (data.object === 'data_source') data.properties.Term = term;
    const rows = pathname.endsWith('/query') ? data.results : pathname.startsWith('/v1/pages/') ? [data] : [];
    for (const entry of rows) if (entry.properties.Task) entry.properties.Term = value;
    return new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } });
  };
  const read = createNotionReader('fixture', { request });
  const database = await read(databaseId, { kind: 'database', parent: rootId });
  assert.deepEqual(database.database.dateRanges, ['term']);
  const end = Object.values(database.database.settings.fields).find(({ name }) => name === 'Term(終了)');
  const row = database.entities[0].id;
  for (const reader of [read, createNotionReader('fixture', { request })]) {
    const page = await reader(row, { kind: 'record', parent: databaseId }, database);
    assert.equal(page.record[end.id].value, '2026-01-09');
  }
});

test('a different active workspace blocks writes and a definite rejection can be resumed', async (t) => {
  const output = await fixtureDirectory(t);
  const base = { output, root, target };
  await planMigration({ ...base, mode: 'api', readPage: async () => ({
    title: 'Root', url: notion(root), children: [], body: [{ runs: [{ text: 'Saved' }] }], differences: [],
  }) });
  const wrong = bridgeFixture({ activeWorkspace: false });
  await assert.rejects(transfer({ ...base, bridge: wrong.bridge, apply: true }), /different workspace/);
  assert.deepEqual(wrong.counters(), { creates: 0, patches: 0 });

  const denied = bridgeFixture({ rejectCreate: true });
  const args = { ...base, bridge: denied.bridge, apply: true };
  await assert.rejects(transfer(args), /failed \(403\)/);
  const paused = await migrationStatus(base);
  assert.equal(paused.rejectedCreates, 1);
  assert.equal(paused.pendingCreates, 0);
  assert.equal(paused.created, 0);
  denied.allowWrites();
  const first = await transfer(args);
  assert.equal((await transfer(args)).root, first.root);
  assert.deepEqual(denied.counters(), { creates: 1, patches: 1 });
});

test('Notion API pagination, throttle and child scope feed a resumable transfer', async (t) => {
  // The retry delay is calculated from an absolute deadline. Freeze the
  // clock so elapsed test execution time cannot change the expected delay.
  t.mock.method(Date, 'now', () => 1_800_000_000_000);
  const output = await fixtureDirectory(t);
  let blocked = true;
  const sleeps = [];
  const requested = [];
  const reader = (token) => createNotionReader(token, {
    delay: async (milliseconds) => sleeps.push(milliseconds),
    request: async (input, options) => {
      const url = new URL(input);
      assert.equal(url.origin, 'https://api.notion.com');
      assert.equal(options.headers.Authorization, 'Bearer ' + token);
      assert.equal(options.headers['Notion-Version'], '2026-03-11');
      assert.equal(options.redirect, 'error');
      const [, , route, id] = url.pathname.split('/');
      assert([root, child].includes(id), 'Ordinary links must not widen source scope');
      requested.push(id);
      if (blocked) {
        blocked = false;
        return new Response(null, { status: 429, headers: { 'Retry-After': '2' } });
      }
      if (id === child && token === 'notion-fixture')
        return new Response(null, { status: 401 });
      if (route === 'pages')
        return json({ object: 'page', id, url: notion(id),
          properties: { Name: { type: 'title', title: [text(id === root ? 'Root' : 'Child')] } } });
      if (id === root && !url.searchParams.has('start_cursor')) return json({ results: [
        block('paragraph', { rich_text: [text('Child link', notion(child)), text('Other page', notion(outside))] }),
      ], has_more: true, next_cursor: 'next page' });
      if (id === root) {
        assert.equal(url.searchParams.get('start_cursor'), 'next page');
        return json({ results: [block('child_page', { title: 'Child' }, child),
          block('callout', { rich_text: [] })], has_more: false });
      }
      return json({ results: [block('paragraph', { rich_text: [text('Back', notion(root))] })], has_more: false });
    },
  });
  const base = { output, root, target };
  await assert.rejects(withLock(output, () =>
    planMigration({ ...base, mode: 'api', readPage: reader('notion-fixture') })), /Notion read failed \(401\)/);
  const paused = await migrationStatus(base);
  assert.equal(paused.phase, 'collecting-source');
  assert.equal(paused.fetched, 1);
  assert.equal(paused.discovered, 2);
  assert.equal(paused.nextSource.id, child);
  const calledBeforeResume = requested.length;
  const summary = await withLock(output, () => planMigration({ ...base, mode: 'api', readPage: reader('renewed-fixture') }));
  assert.deepEqual(requested.slice(calledBeforeResume), [child, child]);
  assert.equal(summary.pages, 2);
  assert.equal(summary.outsideLinks, 1);
  assert.deepEqual(summary.differences, {});
  assert.deepEqual(sleeps, [2000]);
  assert(requested.length >= 6);
  assert(!((await readFile(join(output, 'pages', root + '.json'), 'utf8')).includes('notion-fixture')));

  const mock = bridgeFixture({ interrupt: true });
  const args = { output, root, target, bridge: mock.bridge, apply: true, delay: async () => {} };
  await assert.rejects(transfer({ ...args, allowDifferences: true }), /Response lost after create/);
  assert.equal((await migrationStatus(base)).pendingCreates, 1);
  await transfer({ ...args, allowDifferences: true });
  const report = await transfer({ ...args, apply: false });
  assert.equal(report.verified, 2);
  assert.equal((await migrationStatus(base)).phase, 'verified');
  assert.deepEqual(mock.counters(), { creates: 2, patches: 2 });
  const receipt = await readJson(join(output, 'receipt.json'));
  const fields = [...mock.pages.values()].flatMap(({ document }) =>
    Object.values(document.content.blocks).flatMap(({ content }) => content ?? []));
  const links = Object.fromEntries(fields.map((run) => [run.text, run.marks?.find((mark) => mark.type === 'link')?.attrs.href]));
  assert.equal(links['Child link'], receipt.pages[child].destinationUrl);
  assert.equal(links.Back, receipt.pages[root].destinationUrl);
  assert.equal(links['Other page'], notion(outside));
  await transfer({ ...args, allowDifferences: true });
  assert.deepEqual(mock.counters(), { creates: 2, patches: 2 });
  const saved = mock.pages.get(receipt.pages[child].id).document.content;
  Object.values(saved.blocks)[0].content[0].text = 'Edited since migration';
  await assert.rejects(transfer({ ...args, apply: false }), /Saved content differs/);
  const lastCheck = await migrationStatus(base);
  assert.equal(lastCheck.verified, 1);
  assert.equal(lastCheck.verifiedAt, null);
  assert.equal(lastCheck.nextSource.id, child);
  assert.deepEqual(mock.counters(), { creates: 2, patches: 2 });
});

test('plugin snapshots use the same link and save checks and reject incomplete children', async (t) => {
  const output = await fixtureDirectory(t);
  const first = { url: notion(root), title: 'Root', children: [notion(child)], differences: [],
    markdown: '# Root\n\n**Go** <mention url="' + notion(child) + '">forward</mention>\n\n' +
      '<page url="' + notion(child) + '">\nChild\n</page>' };
  const second = { url: notion(child), title: 'Child', children: [], differences: [],
    markdown: '[Back](' + notion(root) + ')\n\n<mention url="' + notion(root) + '" />' };
  await assert.rejects(createPluginReader({ pages: [first] })(root), /missing a listed child/);
  await assert.rejects(createPluginReader({ pages: [{ ...first, incomplete: true }, second] })(root), /incomplete/);
  const snapshotDirectory = join(output, 'capture');
  await mkdir(snapshotDirectory);
  await writeFile(join(snapshotDirectory, root + '.json'), JSON.stringify(first));
  const state = await migrationStatus({ output, root, target, plugin: { snapshotDirectory } });
  assert.equal(state.fetched, 1);
  assert.deepEqual(state.nextSource, { id: child, url: notion(child) });
  assert.equal(state.next, 'capture-page');
  await writeFile(join(snapshotDirectory, child + '.json'), JSON.stringify(second));
  const captured = await pluginCapture(root, { snapshotDirectory });
  assert.equal(captured.progress.totalKnown, true);
  const plan = await planMigration({ output, root, target, mode: 'plugin',
    pluginHash: captured.hash, readPage: createPluginReader(captured.snapshot) });
  assert.deepEqual(plan.differences, {});
  assert.equal(plan.insideLinks, 4);
  const mock = bridgeFixture();
  const args = { output, root, target, bridge: mock.bridge };
  await transfer({ ...args, apply: true });
  assert.equal((await transfer({ ...args, apply: false })).verified, 2);
  const verified = await readJson(join(output, 'migration-report.verify.json'));
  assert.equal(verified.schemaVersion, 1);
  assert.equal(verified.mode, 'plugin');
  assert.equal(verified.status, 'verified');
  assert.deepEqual(verified.counts, { pages: 2, databases: 0, records: 0 });
  assert.deepEqual(verified.differences, []);
  assert.deepEqual(mock.counters(), { creates: 2, patches: 2 });
  const receipt = await readJson(join(output, 'receipt.json'));
  const rootBlocks = Object.values(mock.pages.get(receipt.pages[root].id).document.content.blocks);
  assert.equal(rootBlocks[0].type, 'heading1');
  const forward = rootBlocks[1].content.find((run) => run.text === 'forward');
  assert.equal(forward.marks[0].attrs.href, receipt.pages[child].destinationUrl);
});

test('MCP filter bar rules reach the view and an unconverted view setting is reported', async (t) => {
  const output = await fixtureDirectory(t);
  const sourceUrl = 'collection://' + 'b'.repeat(32);
  const snapshot = { pages: [{
    url: notion(root), title: 'Parent', children: [], differences: [], markdown: '',
    databases: [{ url: notion(databaseId), title: 'Tasks', mcp: {
      dataSource: { url: sourceUrl, schema: {
        Task: { type: 'title' }, Archived: { type: 'checkbox' },
        Status: { type: 'select', options: [{ name: 'Done', color: 'green' }] },
      } },
      views: [{ url: 'view://' + 'e'.repeat(32), state: {
        name: 'Open work', type: 'table', dataSourceUrl: sourceUrl, displayProperties: ['Task', 'Status'],
        // Notion keeps the filter bar apart from the advanced builder. Both narrow the view.
        simpleFilters: [{ id: 'f1', filter: { type: 'property', property: 'Archived',
          propertyType: 'checkbox', operator: 'checkbox_is_not', value: { type: 'exact', value: true } } }],
        advancedFilter: { type: 'property', property: 'Status', propertyType: 'select',
          operator: 'enum_is', value: { type: 'exact', value: 'Done' } },
        // No converter reads this one. A setting Notion adds later lands here too.
        someNewNotionSetting: 'large',
      } }],
      rows: { has_more: false, results: [{ url: notion(outside), Task: 'Example',
        Status: 'Done', Archived: '__NO__' }] },
      recordMarkdown: { [notion(outside)]: 'Example body' },
    } }],
  }] };
  const plan = await planMigration({ output, root, target, mode: 'plugin',
    readPage: createPluginReader(snapshot) });
  assert.deepEqual([plan.databases, plan.views], [1, 1]);
  const page = await readJson(join(output, 'pages', databaseId + '.json'));
  const settings = page.database.views[0].settings;
  // The filter bar rule is lost silently when only the advanced filter is read.
  assert.deepEqual(Object.values(settings.filters).map(({ operator }) => operator).sort(),
    ['is_false', 'is_in']);
  assert.deepEqual(page.details, [{ code: 'view-setting', setting: 'someNewNotionSetting', view: 'Open work' }]);
});

test('API and connector lists keep their numbers and whether to-dos are done', async () => {
  const item = (type, line, attrs) => block(type, { rich_text: [text(line)], ...attrs });
  const api = createNotionReader('fixture', {
    async request(input) {
      const { pathname } = new URL(input);
      if (pathname === '/v1/pages/' + root)
        return json({ object: 'page', id: root, url: notion(root), properties: {} });
      return json({ has_more: false, results: [
        item('numbered_list_item', 'One'), item('numbered_list_item', 'Two'),
        item('paragraph', 'Between'), item('numbered_list_item', 'Again'),
        item('to_do', 'Done', { checked: true }), item('to_do', 'Open', { checked: false }),
      ] });
    },
  });
  const plugin = createPluginReader({ pages: [{
    url: notion(root), title: 'Lists', children: [], differences: [],
    markdown: '1. One\n2. Two\n\nBetween\n\n1. Again\n\n- [x] Done\n- [ ] Open',
  }] });
  for (const read of [api, plugin])
    assert.deepEqual((await read(root)).body.map(({ runs }) => runs.map(run => run.text).join('')),
      ['1. One', '2. Two', 'Between', '1. Again', '☑ Done', '☐ Open']);
});
