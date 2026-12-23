// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { generateNKeysBetween } from 'fractional-indexing';
import { writeMigrationReport } from '../skills/notion-to-tsuzunowa/migration-report.mjs';
import { API_TREE_VERSION, PLUGIN_TREE_VERSION, UNAVAILABLE_DATABASE, notionId } from './source.mjs';
import { stableId } from './database.mjs';

export const hash = (text) => createHash('sha256').update(text).digest('hex');
const nodeId = /^[0-9a-z]{8,80}$/i;
const serialize = (value) => JSON.stringify(value, (_, item) =>
  item && typeof item === 'object' && !Array.isArray(item) ?
    Object.fromEntries(Object.entries(item).sort(([left], [right]) => left.localeCompare(right))) : item);

export async function readJson(path) {
  const text = await readFile(path, 'utf8');
  return parseJson(text);
}

export function parseJson(text) {
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('A migration JSON file is invalid');
  }
}

async function existingJson(path) {
  try {
    return await readJson(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function saveJson(path, value) {
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(temp, path);
  } finally {
    await unlink(temp).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  }
}

export async function withLock(output, run) {
  await mkdir(output, { recursive: true, mode: 0o700 });
  const path = join(output, '.migration.lock');
  let handle;
  try {
    handle = await open(path, 'wx', 0o600);
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('The migration directory is locked by another run');
    throw error;
  }
  try {
    await handle.writeFile(String(process.pid));
    return await run();
  } finally {
    await handle.close();
    await unlink(path);
  }
}

function origin(value, description) {
  const url = new URL(value);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  assert(!url.username && !url.password && url.pathname === '/' && !url.search && !url.hash &&
    (url.protocol === 'https:' || (url.protocol === 'http:' && loopback)),
  description + ' must be an HTTPS origin or a loopback HTTP origin');
  return url.origin;
}

export function targetOf(config) {
  const { bridgeAccountId, workspaceId, userId, parentId, ledgerParentId } = config.target ?? {};
  assert(typeof bridgeAccountId === 'string' && /^acc_[A-Za-z0-9_-]+$/.test(bridgeAccountId),
    'Set the intended Bridge account ID');
  for (const id of [workspaceId, userId, parentId])
    assert(typeof id === 'string' && nodeId.test(id), 'Set the intended workspace, user and destination IDs');
  if (ledgerParentId !== undefined) assert(typeof ledgerParentId === 'string' &&
    nodeId.test(ledgerParentId) && ledgerParentId !== parentId, 'Choose a separate page for the migration ledger');
  return { bridgeUrl: origin(config.target.bridgeUrl, 'Bridge URL'),
    ...(ledgerParentId && { ledgerParentId }),
    webUrl: origin(config.target.webUrl, 'Tsuzunowa Web URL'), bridgeAccountId, workspaceId, userId, parentId };
}

class BridgeRequestError extends Error {
  constructor(method, route, status) {
    super('Bridge ' + method + ' ' + route + ' failed (' + status + ')');
    this.status = status;
  }
}

export function createBridge(target, token, request = fetch) {
  assert(token, 'Set TSUZUNOWA_MIGRATION_BRIDGE_KEY to the key for the destination account');
  return async (route, method = 'GET', data) => {
    const response = await request(target.bridgeUrl + '/v1' + route, {
      method, redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { Authorization: 'Bearer ' + token, ...(data && { 'Content-Type': 'application/json' }) },
      ...(data && { body: JSON.stringify(data) }),
    });
    if (!response.ok) throw new BridgeRequestError(method, route, response.status);
    return response.json().catch(() => { throw new Error('Bridge returned an invalid response'); });
  };
}

export async function checkDestination(target, bridge) {
  const health = await bridge('/health');
  assert(health.ok && health.account_id === target.bridgeAccountId, 'Bridge account does not match the plan');
  const workspaces = await bridge('/workspaces');
  const membership = workspaces.find((row) => row.workspaceId === target.workspaceId && row.userId === target.userId);
  assert(membership?.accountId,
    'Destination workspace user does not match the plan');
  // The membership list covers every workspace. /users is scoped to the
  // workspace selected by this Bridge session, and user IDs belong to one workspace.
  const activeUsers = await bridge('/users');
  assert(activeUsers.some((user) => user.id === target.userId),
    'Bridge selected a different workspace. Select the planned workspace in Bridge Admin.');
  const parent = await bridge('/nodes/' + target.parentId);
  assert(parent.id === target.parentId && ['space', 'page'].includes(parent.type) &&
    (!parent.workspaceId || parent.workspaceId === target.workspaceId),
  'Choose a Space or page in the bound Bridge workspace');
  if (target.ledgerParentId) {
    const ledger = await bridge('/nodes/' + target.ledgerParentId);
    assert(ledger.id === target.ledgerParentId && ledger.type === 'page' &&
      (!ledger.workspaceId || ledger.workspaceId === target.workspaceId),
    'Choose a separate ledger page in the bound Bridge workspace');
  }
  return { destination: pageUrl(target, parent.id), workspaceId: target.workspaceId,
    userId: target.userId, parentId: parent.id, parentType: parent.type,
    ...(target.ledgerParentId && { ledgerParent: pageUrl(target, target.ledgerParentId) }) };
}

const cachePath = (output, id) => join(output, 'pages', id + '.json');
const pageUrl = (target, id) => [target.webUrl, target.workspaceId, id].join('/');
const notionUrl = (id) => 'https://www.notion.so/' + id;
const destinationLink = (entry, links, target) => {
  const id = entry.page ?? notionId(entry.href);
  if (!id) return entry.href;
  return links[id]?.id ? pageUrl(target, links[id].id) : entry.href ?? notionUrl(id);
};

async function* walkPages(root, readPage, rootKind = 'page') {
  const queue = [{ id: root, parent: null, kind: rootKind, url: notionUrl(root) }];
  const seen = new Set([root]);
  for (const entry of queue) {
    const page = await readPage(entry.id, entry);
    const ready = page && !page.incomplete;
    if (ready) {
      assert(Array.isArray(page.children), 'A source page is missing its child page list');
      const children = [...page.children.map((id) => ({ id, kind: 'page' })), ...(page.entities ?? [])];
      for (const { id: reference, kind, sourceBlockId } of children) {
        const id = notionId(reference);
        assert(id && !seen.has(id) && ['page', 'database', 'record'].includes(kind),
          'Invalid, duplicate or circular item in the source hierarchy');
        seen.add(id);
        queue.push({ id, parent: entry.id, kind,
          ...(sourceBlockId && { sourceBlockId }),
          url: reference.startsWith('https:') ? reference : notionUrl(id) });
      }
    }
    yield { ...entry, page: ready ? page : null };
  }
}

export async function pluginCapture(root, { snapshot, snapshotDirectory }) {
  let readPage;
  let legacyHash;
  if (snapshotDirectory) {
    readPage = (id) => existingJson(join(snapshotDirectory, id + '.json'));
  } else {
    const data = await readFile(snapshot, 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    const captured = new Map();
    if (data !== null) {
      legacyHash = hash(data);
      const input = parseJson(data);
      assert(Array.isArray(input.pages), 'Expected a Notion plugin snapshot with a pages array');
      for (const page of input.pages) {
        const id = notionId(page.url);
        assert(id && !captured.has(id), 'Invalid or duplicate page in the Notion plugin snapshot');
        captured.set(id, page);
      }
    }
    readPage = async (id) => captured.get(id) ?? null;
  }
  const pages = [];
  let discovered = 0;
  let nextSource;
  for await (const { id, url, page } of walkPages(root, readPage)) {
    discovered++;
    if (!page) {
      nextSource ??= { id, url };
      continue;
    }
    assert(notionId(page.url) === id, 'The plugin capture returned a different page ID');
    pages.push(page);
  }
  return { snapshot: { pages }, hash: legacyHash ?? hash(serialize(pages)),
    progress: { discovered, fetched: pages.length, totalKnown: !nextSource, nextSource: nextSource ?? null } };
}

export async function planMigration({ output, root, rootKind, target, mode, readPage, pluginHash }) {
  const path = join(output, 'plan.json');
  const config = { root, target, mode, ...(rootKind === 'database' && { rootKind }),
    ...(pluginHash ? { pluginHash } : {}) };
  const started = join(output, 'source.json');
  const previous = await existingJson(started);
  if (previous) assert.deepEqual(previous.config, config, 'Resume with the same source, snapshot and target');
  const runId = previous?.runId ?? randomUUID();
  if (!previous) await saveJson(started, { runId, config });
  const complete = await existingJson(path);
  if (complete) {
    await reportConnectedMigration(output, complete);
    return planSummary(complete);
  }
  await mkdir(join(output, 'pages'), { recursive: true, mode: 0o700 });
  const inventory = [];
  const databases = new Map();
  const unavailableDatabases = new Map();
  const differences = {};
  const referenced = new Map();
  async function readSource(id, entry) {
    const cached = await existingJson(cachePath(output, id));
    // An interrupted older API plan may have cached the containing page
    // without database locations, synced children, column or toggle boundaries.
    const hasHeading = (body) => body.some((block) =>
      block.level || block.columns?.some(hasHeading));
    const needsRefresh = cached && ((mode === 'api' && cached.apiTreeVersion !== API_TREE_VERSION &&
      (cached.entities?.some(({ kind }) => kind === 'database') ||
        cached.differences.some((code) => ['block:callout', 'block:synced_block', 'block:column_list', 'block:column', 'block:toggle', 'block:heading_1', 'block:heading_2', 'block:heading_3'].includes(code)) ||
        hasHeading(cached.body))) || (mode === 'plugin' && cached.pluginTreeVersion !== PLUGIN_TREE_VERSION &&
        cached.differences.includes('markdown:html')));
    return cached && !needsRefresh ? cached : readPage(id, entry, databases.get(entry.parent));
  }
  for await (const { id, parent, kind, page } of walkPages(root, readSource, rootKind)) {
    assert(page && !page.incomplete, 'An incomplete source page cannot be planned');
    for (const run of bodyRuns(page.body)) {
      const reference = run.page ?? notionId(run.href);
      if (reference) referenced.set(reference, (referenced.get(reference) ?? 0) + 1);
      if (reference && run.href && new URL(run.href).hash) differences['page-anchor'] = 1;
    }
    for (const reason of new Set(page.differences)) differences[reason] = (differences[reason] ?? 0) + 1;
    for (const database of page.unavailableDatabases ?? []) unavailableDatabases.set(database.id, database);
    await saveJson(cachePath(output, id), page);
    if (page.database) databases.set(id, { database: page.database });
    inventory.push({ id, parent, ...(kind !== 'page' && { kind }),
      ...(page.database && { views: page.database.views.length }), sha256: hash(serialize(page)) });
  }
  const seen = new Set(inventory.map(({ id }) => id));
  let insideLinks = 0;
  let outsideLinks = 0;
  for (const [id, count] of referenced) {
    if (seen.has(id)) insideLinks += count;
    else outsideLinks += count;
  }
  const plan = { runId, config, inventory, differences, insideLinks, outsideLinks,
    ...(unavailableDatabases.size && { unavailableDatabases: [...unavailableDatabases.values()] }) };
  await saveJson(path, plan);
  await reportConnectedMigration(output, plan);
  return planSummary(plan);
}

const planSummary = (plan) => ({ pages: plan.inventory.filter(({ kind }) => !kind).length,
  ...((plan.unavailableDatabases?.length || plan.inventory.some(({ kind }) => kind === 'database')) && {
    databases: plan.inventory.filter(({ kind }) => kind === 'database').length,
    records: plan.inventory.filter(({ kind }) => kind === 'record').length,
    views: plan.inventory.reduce((count, entry) => count + (entry.views ?? 0), 0),
  }),
  ...(plan.unavailableDatabases?.length && { unavailableDatabases: plan.unavailableDatabases.length }),
  insideLinks: plan.insideLinks, outsideLinks: plan.outsideLinks,
  differences: plan.differences, destination: pageUrl(plan.config.target, plan.config.target.parentId) });

async function reportConnectedMigration(output, plan, ledger, rootId) {
  const { mode, root, target } = plan.config;
  const { pages, databases = 0, records = 0 } = planSummary(plan);
  const unavailable = plan.unavailableDatabases ?? [];
  const unavailableIds = new Set(unavailable.map(({ id }) => id));
  const differences = ledger
    ? ledger.flatMap(({ sourceId, sourceUrl, destinationUrl, reasons, details }) => {
        const source = { id: sourceId, url: sourceUrl };
        const destination = destinationUrl ? { url: destinationUrl } : undefined;
        const include = (code) => code !== UNAVAILABLE_DATABASE ||
          !unavailable.length || unavailableIds.has(sourceId);
        const detailedCodes = new Set(details.map(({ code }) => code));
        return [
          ...details.filter(({ code }) => include(code))
            .map(({ code, view, setting }) => ({ code, source, destination, view, setting })),
          ...reasons.filter((code) => include(code) && !detailedCodes.has(code))
            .map((code) => ({ code, source, destination })),
        ];
      })
    : [
        ...Object.entries(plan.differences)
          .filter(([code]) => code !== UNAVAILABLE_DATABASE || !unavailable.length)
          .map(([code, count]) => ({ code, count })),
        ...unavailable.map(({ id, sourceUrl, reason }) => ({
          code: UNAVAILABLE_DATABASE, source: { id, url: sourceUrl }, setting: reason,
        })),
      ];
  await writeMigrationReport(output, {
    mode, runner: 'connected', phase: ledger ? 'verify' : 'plan',
    status: ledger ? 'verified' : 'planned', source: { id: root },
    destination: { workspaceId: target.workspaceId, parentId: target.parentId,
      rootId, url: pageUrl(target, rootId ?? target.parentId) },
    counts: { pages, databases, records }, differences,
  });
}

export async function migrationStatus({ output, root, rootKind, target, plugin }) {
  const [start, plan, receipt, verification] = await Promise.all(
    ['source.json', 'plan.json', 'receipt.json', 'verification.json'].map((file) => existingJson(join(output, file))),
  );
  const config = plan?.config ?? start?.config;
  if (config) {
    assert.equal(config.root, root, 'Use the source URL that was planned');
    assert.equal(config.rootKind ?? 'page', rootKind ?? 'page', 'Use the source type that was planned');
    assert.deepEqual(config.target, target, 'Use the destination that was planned');
  }
  if (!plan) {
    let source;
    if (plugin && (!config || config.mode === 'plugin')) {
      source = (await pluginCapture(root, plugin)).progress;
    } else {
      source = { discovered: 0, fetched: 0, totalKnown: false, nextSource: null };
      for await (const { id, url, page } of walkPages(root, (id) => existingJson(cachePath(output, id)), rootKind)) {
        source.discovered++;
        if (page) source.fetched++;
        else source.nextSource ??= { id, url };
      }
      source.totalKnown = !source.nextSource;
    }
    const next = plugin && (!config || config.mode === 'plugin') ?
      (source.totalKnown ? 'plan-plugin' : 'capture-page') : 'plan-api';
    return { phase: source.totalKnown ? 'ready-to-plan' : 'collecting-source', ...source,
      created: 0, saved: 0, verified: 0, next };
  }
  if (receipt) assert.equal(receipt.runId, plan.runId, 'The receipt belongs to a different plan');
  if (verification) assert.equal(verification.runId, plan.runId, 'The verification belongs to a different plan');
  const rows = plan.inventory.map(({ id }) => receipt?.pages[id]);
  const created = rows.filter((row) => row?.id).length;
  const saved = rows.filter((row) => row?.saved).length;
  const pendingCreates = rows.filter((row) => row && !row.id && !row.rejectedStatus).length;
  const rejectedCreates = rows.filter((row) => row?.rejectedStatus).length;
  const verified = verification?.checked ?? 0;
  const total = rows.length;
  const ledgerPending = !!target.ledgerParentId && !receipt?.ledger;
  const phase = !receipt ? 'ready-to-apply' :
    saved < total ? (created < total ? 'creating-pages' : 'saving-content') :
    ledgerPending ? 'saving-ledger' :
    verification?.completedAt ? 'verified' : verification ? 'verifying' : 'ready-to-verify';
  const next = saved < total || ledgerPending ? 'apply' : verification?.completedAt ? null : 'verify';
  const nextIndex = created < total ? rows.findIndex((row) => !row?.id) :
    saved < total ? rows.findIndex((row) => !row?.saved) : verified;
  const pending = plan.inventory[nextIndex]?.id;
  return { phase, ...planSummary(plan), discovered: total, fetched: total, totalKnown: true,
    created, saved, verified, pendingCreates, rejectedCreates, next,
    nextSource: pending ? { id: pending, url: notionUrl(pending) } : null,
    verifiedAt: verification?.completedAt ?? null };
}

function* bodyRuns(body) {
  for (const block of body) {
    if (block.columns) {
      for (const column of block.columns) yield* bodyRuns(column);
    } else {
      yield* block.runs ?? [];
      if (block.node) yield { page: block.node.id };
      if (block.block) yield* bodyRuns(block.block.body);
      if (block.toggle) yield* bodyRuns(block.toggle);
    }
  }
}

function toContent(page, targetId, links, target) {
  const blocks = {};
  function addBody(body, parentId) {
    const entries = body.length ? body : [{ runs: [] }];
    const indexes = generateNKeysBetween(null, null, entries.length);
    for (const [position, { runs, level, columns, toggle, block, node }] of entries.entries()) {
      const id = '0' + hash(parentId + ':' + position).slice(0, 25) + 'bl';
      const index = indexes[position];
      if (node) {
        const destination = links[node.id]?.id;
        assert(destination && ['page', 'database'].includes(node.kind) && !blocks[destination],
          'A native child reference must have one planned destination');
        blocks[destination] = { id: destination, type: node.kind, parentId, index,
          ...(node.kind === 'database' && { attrs: { inline: true } }) };
        continue;
      }
      if (block) {
        assert(['blockquote', 'bulletList', 'orderedList', 'taskList', 'listItem', 'taskItem'].includes(block.type),
          'Unsupported hierarchical source block');
        blocks[id] = { id, type: block.type, parentId, index, ...(block.attrs && { attrs: block.attrs }) };
        addBody(block.body, id);
        continue;
      }
      if (columns) {
        blocks[id] = { id, type: 'columnList', parentId, index };
        const columnIndexes = generateNKeysBetween(null, null, columns.length);
        for (const [number, body] of columns.entries()) {
          const columnId = '0' + hash(id + ':' + number).slice(0, 25) + 'bl';
          blocks[columnId] = { id: columnId, type: 'column', parentId: id, index: columnIndexes[number] };
          addBody(body, columnId);
        }
        continue;
      }
      if (toggle) {
        blocks[id] = {
          id, type: 'toggle', parentId, index,
          ...(level && { attrs: { headingLevel: level } }),
        };
        addBody([{ runs }, ...toggle], id);
        continue;
      }
      blocks[id] = {
        id, type: level ? 'heading' + level : 'paragraph', parentId, index,
        content: runs.filter(({ text }) => text).map((run) => {
          const href = destinationLink(run, links, target);
          const marks = (run.marks ?? []).map((type) => ({ type }));
          if (run.color) marks.push({ type: 'color', attrs: { color: run.color } });
          if (run.highlight) marks.push({ type: 'highlight', attrs: { highlight: run.highlight } });
          if (href) marks.push({ type: 'link', attrs: { href } });
          return { type: 'text', text: run.text, ...(marks.length ? { marks } : {}) };
        }),
      };
    }
  }
  addBody(page.body, targetId);
  return { type: 'rich_text', blocks };
}

function fingerprint(content) {
  const clean = (value) => {
    if (Array.isArray(value)) return value.map(clean);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).filter(([, child]) => child != null).map(([key, child]) => [key, clean(child)]));
  };
  return content ? hash(serialize(clean(content))) : null;
}

async function readPlannedPage(output, entry) {
  const page = await readJson(cachePath(output, entry.id));
  assert(hash(serialize(page)) === entry.sha256, 'The source snapshot changed after planning');
  return page;
}

async function waitForRecordedPage(bridge, route, id, kind, title, expected, delay) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const actual = await bridge(route);
    if (actual[kind]?.name === title && Number(actual.document?.serverRevision) > 0 &&
        fingerprint(actual.document.content) === expected) return;
    await delay(1000);
  }
  throw new Error('Waiting for saved server revision: ' + id + '. Run apply again to resume without re-importing.');
}

async function ensureDatabaseNode(bridge, target, id, kind, parentId, name, settings, apply, delay) {
  const expected = { type: kind, parentId, name, ...settings,
    ...(kind === 'record' && { databaseId: parentId }) };
  const read = () => bridge('/nodes/' + id).catch((error) => {
    if (error.status === 404) return null;
    throw error;
  });
  let actual = await read();
  if (!actual && apply) {
    try {
      await bridge('/migration/nodes/' + id, 'POST', {
        workspace_id: target.workspaceId, user_id: target.userId, kind, parent_id: parentId, name, settings,
      });
    } catch (error) {
      if (error.status !== 409) throw error;
    }
  }
  for (let attempt = 0; attempt < (apply ? 30 : 1); attempt++) {
    if (attempt > 0 || !actual) actual = await read();
    if (actual) {
      const stored = Object.fromEntries(Object.keys(expected).map((key) => [key, actual[key]]));
      assert(fingerprint(stored) === fingerprint(expected), 'Saved ' + kind + ' differs from the plan: ' + id);
      if (Number(actual.serverRevision) > 0) return actual;
    }
    if (apply) await delay(1000);
  }
  throw new Error('Waiting for saved ' + kind + ' server revision: ' + id + '. Resume the same run.');
}

async function workspaceLedger({ bridge, target, plan, ledger, apply, delay }) {
  const parent = target.ledgerParentId;
  const id = stableId('db', target.workspaceId, parent, 'connected-notion-ledger');
  const names = ['元のNotion URL', '移行先', '差分理由', '差分の詳細'];
  const fields = names.map((name, index) => ({
    id: stableId('fd', id, name), name, index: 'a' + index, type: index < 2 ? 'url' : 'text',
  }));
  const definitions = Object.fromEntries(fields.map((field) => [field.id, field]));
  const ensure = (suffix, key, kind, parentId, name, settings) =>
    ensureDatabaseNode(bridge, target, suffix === 'db' ? id : stableId(suffix, id, key),
      kind, parentId, name, settings, apply, delay);
  await ensure('db', '', 'database', parent, 'Notion移行台帳（接続版）', {
    nameField: { name: '移行対象' }, fields: definitions,
  });
  await ensure('dv', 'history', 'database_view', id, '移行履歴', { layout: 'table', index: 'a0' });
  const reasonField = fields[2].id;
  await ensure('dv', 'differences', 'database_view', id, '再移行候補', {
    layout: 'table', index: 'a1',
    filters: { [reasonField]: { id: reasonField, fieldId: reasonField, type: 'field', operator: 'is_not_empty' } },
  });
  for (const entry of ledger) {
    const values = [
      entry.sourceUrl,
      entry.destinationUrl,
      entry.reasons.join(', '),
      entry.details.map(({ code, setting, view }) => [view, code, setting].filter(Boolean).join(' / ')).join('\n'),
    ];
    await ensure('rc', plan.runId + entry.sourceId, 'record', id, entry.title, {
      fields: Object.fromEntries(fields.flatMap(({ id }, index) => values[index] ?
        [[id, { type: index < 2 ? 'string' : 'text', value: values[index] }]] : [])),
    });
  }
  return pageUrl(target, id);
}

export async function transfer({ output, root, rootKind, target, bridge, apply, allowDifferences, delay = wait }) {
  const plan = await readJson(join(output, 'plan.json'));
  assert.equal(plan.config.root, root, 'Use the source URL that was planned');
  assert.equal(plan.config.rootKind ?? 'page', rootKind ?? 'page', 'Use the source type that was planned');
  assert.deepEqual(plan.config.target, target, 'Use the destination that was planned');
  if (apply && Object.keys(plan.differences).length && !allowDifferences)
    throw new Error('Review the plan differences before using apply --allow-differences');
  const path = join(output, 'receipt.json');
  const receipt = await existingJson(path) ?? { runId: plan.runId, pages: {} };
  assert.equal(receipt.runId, plan.runId, 'The receipt belongs to a different plan');
  const links = receipt.pages;
  await checkDestination(target, bridge);
  if (target.ledgerParentId || plan.inventory.some(({ kind }) => kind === 'database')) {
    const capability = await bridge('/migration/capabilities').catch((error) => {
      if (error.status === 404) throw new Error('This plan needs Tsuzunowa Bridge with database migration support');
      throw error;
    });
    assert.equal(capability.database_nodes, 1, 'This plan needs Tsuzunowa Bridge with database migration support');
  }
  const verificationPath = join(output, 'verification.json');
  const verification = apply ? null : { runId: plan.runId, checked: 0 };
  if (verification) {
    assert(plan.inventory.every(({ id }) => links[id]?.saved), 'Run apply before verifying the saved tree');
    await saveJson(verificationPath, verification);
  }

  if (apply) {
    // Validate snapshots before writing and create every destination ID before linking content.
    for (const entry of plan.inventory) await readPlannedPage(output, entry);
    for (const entry of plan.inventory) {
      const { id, parent, kind } = entry;
      const parentId = parent ? links[parent].id : target.parentId;
      if (kind) {
        const page = await readPlannedPage(output, entry);
        const destination = stableId(kind === 'database' ? 'db' : 'rc', plan.runId, id);
        const settings = kind === 'database' ? page.database.settings : { fields: page.record };
        await ensureDatabaseNode(bridge, target, destination, kind, parentId, page.title, settings, true, delay);
        links[id] ??= { id: destination, parentId };
        await saveJson(path, receipt);
        continue;
      }
      const marker = 'Notion import ' + hash(plan.runId + id).slice(0, 24);
      const prior = links[id];
      if (prior?.id) continue;
      if (prior) {
        assert(prior.marker === marker && prior.parentId === parentId,
          'The pending page does not match this import');
        const children = await bridge('/nodes/' + parentId + '/children?type=page');
        const matches = children.filter((child) => child.name === marker && child.parentId === parentId);
        if (matches.length === 1 && nodeId.test(matches[0].id ?? '')) {
          links[id] = { parentId, marker, id: matches[0].id };
          await saveJson(path, receipt);
          continue;
        }
        assert(matches.length === 0 && [401, 403].includes(prior.rejectedStatus),
          'A pending page could not be reconciled: ' + marker + '. Inspect the destination before starting a new import.');
      }
      const row = { parentId, marker };
      links[id] = row;
      await saveJson(path, receipt);
      let created;
      try {
        created = await bridge('/nodes/' + parentId + '/pages', 'POST', { name: marker });
      } catch (error) {
        if (error instanceof BridgeRequestError && [401, 403].includes(error.status)) {
          row.rejectedStatus = error.status;
          await saveJson(path, receipt);
        }
        throw error;
      }
      assert(nodeId.test(created.id ?? '') && created.parentId === parentId && created.name === marker,
        'Bridge did not confirm the new page. Resume to reconcile the pending creation.');
      row.id = created.id;
      await saveJson(path, receipt);
    }
  }

  for (const entry of plan.inventory) {
    const row = links[entry.id];
    assert(row?.id && (apply || row.saved), 'Run apply before verifying the saved tree');
    const page = await readPlannedPage(output, entry);
    if (entry.kind === 'database') {
      await ensureDatabaseNode(bridge, target, row.id, 'database', row.parentId, page.title,
        page.database.settings, apply, delay);
      for (const view of page.database.views) {
        const viewId = stableId('dv', row.id, view.sourceId);
        await ensureDatabaseNode(bridge, target, viewId, 'database_view', row.id, view.name,
          view.settings, apply, delay);
      }
      if (apply && !row.saved) await markSaved(row, page);
      await countVerification();
      continue;
    }
    const kind = entry.kind ?? 'page';
    const route = kind === 'record' ? '/records/' + row.id + '/content' : '/pages/' + row.id;
    if (kind === 'record') await ensureDatabaseNode(bridge, target, row.id, 'record', row.parentId,
      page.title, { fields: page.record }, apply, delay);
    const actual = await bridge(route);
    const node = actual[kind];
    assert(node?.id === row.id && node.parentId === row.parentId &&
      (node.name === page.title || node.name === row.marker),
    'The imported page was moved or renamed: ' + row.id);
    const content = toContent(page, row.id, links, target);
    const expected = fingerprint(content);
    if (apply && !row.saved) {
      const stored = fingerprint(actual.document?.content);
      assert(stored === expected || !Object.keys(actual.document?.content?.blocks ?? {}).length,
        'The imported page already has different content: ' + row.id);
      if (stored !== expected || node.name !== page.title)
        await bridge(route, kind === 'record' ? 'PUT' : 'PATCH', {
          ...(kind === 'page' && { name: page.title }), content,
        });
    }
    if (!apply || row.saved) {
      assert(node.name === page.title && Number(actual.document?.serverRevision) > 0 &&
        fingerprint(actual.document.content) === expected, 'Saved content differs from the plan: ' + row.id);
      await countVerification();
      continue;
    }
    await waitForRecordedPage(bridge, route, row.id, kind, page.title, expected, delay);
    await markSaved(row, page);
  }
  async function countVerification() {
    if (verification) {
      verification.checked++;
      await saveJson(verificationPath, verification);
    }
  }
  async function markSaved(row, page) {
    row.saved = true;
    row.title = page.title;
    row.sourceUrl = page.url;
    row.destinationUrl = pageUrl(target, row.id);
    row.differences = page.differences;
    if (page.details?.length) row.details = page.details;
    await saveJson(path, receipt);
  }
  const ledger = plan.inventory.map(({ id, kind }) => ({
    kind: kind ?? 'page', sourceId: id, sourceUrl: links[id].sourceUrl,
    title: links[id].title ?? links[id].sourceUrl,
    destinationUrl: links[id].destinationUrl, fidelity: links[id].differences.length ? 'differences' : 'checked',
    reasons: links[id].differences, details: links[id].details ?? [],
  }));
  for (const { id, title, sourceUrl, reason } of plan.unavailableDatabases ?? [])
    ledger.push({ kind: 'database', sourceId: id, title, sourceUrl, destinationUrl: null,
      fidelity: 'differences', reasons: [UNAVAILABLE_DATABASE], details: [{ code: UNAVAILABLE_DATABASE, setting: reason }] });
  let ledgerUrl;
  if (target.ledgerParentId) {
    assert(!Object.values(links).some(({ id }) => id === target.ledgerParentId), 'Place the ledger outside the imported tree');
    ledgerUrl = await workspaceLedger({ bridge, target, plan, ledger, apply, delay });
    if (apply) {
      receipt.ledger = ledgerUrl;
      await saveJson(path, receipt);
    }
  }
  if (verification) {
    await saveJson(join(output, 'migration-ledger.json'), ledger);
    await reportConnectedMigration(output, plan, ledger, links[root].id);
    verification.completedAt = new Date().toISOString();
    await saveJson(verificationPath, verification);
  }
  return { ...planSummary(plan), root: pageUrl(target, links[root].id), verified: plan.inventory.length,
    ...(ledgerUrl && { ledger: ledgerUrl }) };
}
