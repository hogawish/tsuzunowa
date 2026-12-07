// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { generateNKeysBetween } from 'fractional-indexing';
import { notionId } from './source.mjs';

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
  const { bridgeAccountId, workspaceId, userId, parentId } = config.target ?? {};
  assert(typeof bridgeAccountId === 'string' && /^acc_[A-Za-z0-9_-]+$/.test(bridgeAccountId),
    'Set the intended Bridge account ID');
  for (const id of [workspaceId, userId, parentId])
    assert(typeof id === 'string' && nodeId.test(id), 'Set the intended workspace, user and destination IDs');
  return { bridgeUrl: origin(config.target.bridgeUrl, 'Bridge URL'),
    webUrl: origin(config.target.webUrl, 'Tsuzunowa Web URL'), bridgeAccountId, workspaceId, userId, parentId };
}

export function createBridge(target, token, request = fetch) {
  assert(token, 'Set TSUZUNOWA_MIGRATION_BRIDGE_KEY to the key for the destination account');
  return async (route, method = 'GET', data) => {
    const response = await request(target.bridgeUrl + '/v1' + route, {
      method, redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { Authorization: 'Bearer ' + token, ...(data && { 'Content-Type': 'application/json' }) },
      ...(data && { body: JSON.stringify(data) }),
    });
    if (!response.ok) throw new Error('Bridge ' + method + ' ' + route + ' failed (' + response.status + ')');
    return response.json().catch(() => { throw new Error('Bridge returned an invalid response'); });
  };
}

async function checkDestination(target, bridge) {
  const health = await bridge('/health');
  assert(health.ok && health.account_id === target.bridgeAccountId, 'Bridge account does not match the plan');
  const workspaces = await bridge('/workspaces');
  assert(workspaces.some((row) => row.workspaceId === target.workspaceId && row.userId === target.userId),
    'Destination workspace user does not match the plan');
  const parent = await bridge('/nodes/' + target.parentId);
  assert(parent.id === target.parentId && ['space', 'page'].includes(parent.type) &&
    (!parent.workspaceId || parent.workspaceId === target.workspaceId),
  'Choose a Space or page in the bound Bridge workspace');
}

const cachePath = (output, id) => join(output, 'pages', id + '.json');
const pageUrl = (target, id) => [target.webUrl, target.workspaceId, id].join('/');
const destinationLink = (entry, links, target) => {
  const id = entry.page ?? notionId(entry.href);
  if (!id) return entry.href;
  return links[id]?.id ? pageUrl(target, links[id].id) : entry.href ?? 'https://www.notion.so/' + id;
};

export async function planMigration({ output, root, target, mode, readPage, pluginHash }) {
  const path = join(output, 'plan.json');
  const config = { root, target, mode, ...(pluginHash ? { pluginHash } : {}) };
  const started = join(output, 'source.json');
  const previous = await existingJson(started);
  if (previous) assert.deepEqual(previous.config, config, 'Resume with the same source, snapshot and target');
  const runId = previous?.runId ?? randomUUID();
  if (!previous) await saveJson(started, { runId, config });
  const complete = await existingJson(path);
  if (complete) return planSummary(complete);
  await mkdir(join(output, 'pages'), { recursive: true, mode: 0o700 });
  const inventory = [{ id: root, parent: null }];
  const seen = new Set([root]);
  const differences = {};
  const referenced = new Map();
  for (const entry of inventory) {
    const path = cachePath(output, entry.id);
    const page = await existingJson(path) ?? await readPage(entry.id);
    for (const child of page.children) {
      assert(notionId(child) === child && !seen.has(child), 'Duplicate child or cycle in the source hierarchy');
      seen.add(child);
      inventory.push({ id: child, parent: entry.id });
    }
    for (const block of page.body) {
      for (const run of block.runs) {
        const reference = run.page ?? notionId(run.href);
        if (reference) referenced.set(reference, (referenced.get(reference) ?? 0) + 1);
        if (reference && run.href && new URL(run.href).hash) differences['page-anchor'] = 1;
      }
    }
    for (const reason of new Set(page.differences)) differences[reason] = (differences[reason] ?? 0) + 1;
    await saveJson(path, page);
    entry.sha256 = hash(serialize(page));
  }
  let insideLinks = 0;
  let outsideLinks = 0;
  for (const [id, count] of referenced) {
    if (seen.has(id)) insideLinks += count;
    else outsideLinks += count;
  }
  const plan = { runId, config, inventory, differences, insideLinks, outsideLinks };
  await saveJson(path, plan);
  return planSummary(plan);
}

const planSummary = (plan) => ({ pages: plan.inventory.length, insideLinks: plan.insideLinks, outsideLinks: plan.outsideLinks,
  differences: plan.differences, destination: pageUrl(plan.config.target, plan.config.target.parentId) });

function toContent(page, targetId, links, target) {
  const body = page.body.length ? page.body : [{ runs: [] }];
  const indices = generateNKeysBetween(null, null, body.length);
  return { type: 'rich_text', blocks: Object.fromEntries(body.map(({ runs, level }, index) => {
    const id = '0' + hash(targetId + ':' + index).slice(0, 25) + 'bl';
    return [id, {
      id, type: level ? 'heading' + level : 'paragraph', parentId: targetId, index: indices[index],
      content: runs.filter(({ text }) => text).map((run) => {
        const href = destinationLink(run, links, target);
        const marks = (run.marks ?? []).map((type) => ({ type }));
        if (href) marks.push({ type: 'link', attrs: { href } });
        return { type: 'text', text: run.text, ...(marks.length ? { marks } : {}) };
      }),
    }];
  })) };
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

async function waitForRecordedPage(bridge, id, title, expected, delay) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const actual = await bridge('/pages/' + id);
    if (actual.page?.name === title && Number(actual.document?.serverRevision) > 0 &&
        fingerprint(actual.document.content) === expected) return;
    await delay(1000);
  }
  throw new Error('Waiting for saved server revision: ' + id + '. Run apply again to resume without re-importing.');
}

export async function transfer({ output, root, target, bridge, apply, allowDifferences, delay = wait }) {
  const plan = await readJson(join(output, 'plan.json'));
  assert.equal(plan.config.root, root, 'Use the source URL that was planned');
  assert.deepEqual(plan.config.target, target, 'Use the destination that was planned');
  if (apply && Object.keys(plan.differences).length && !allowDifferences)
    throw new Error('Review the plan differences before using apply --allow-differences');
  const path = join(output, 'receipt.json');
  const receipt = await existingJson(path) ?? { runId: plan.runId, pages: {} };
  assert.equal(receipt.runId, plan.runId, 'The receipt belongs to a different plan');
  const links = receipt.pages;
  await checkDestination(target, bridge);

  if (apply) {
    // Validate snapshots before writing and create every destination ID before linking content.
    for (const entry of plan.inventory) await readPlannedPage(output, entry);
    for (const entry of plan.inventory) {
      const { id, parent } = entry;
      const parentId = parent ? links[parent].id : target.parentId;
      const marker = 'Notion import ' + hash(plan.runId + id).slice(0, 24);
      if (links[id]?.id) continue;
      if (!links[id]) {
        links[id] = { parentId, marker };
        await saveJson(path, receipt);
        const created = await bridge('/nodes/' + parentId + '/pages', 'POST', { name: marker });
        assert(nodeId.test(created.id ?? '') && created.parentId === parentId && created.name === marker,
          'Bridge did not confirm the new page. Resume to reconcile the pending creation.');
        links[id].id = created.id;
      } else {
        assert(links[id].marker === marker && links[id].parentId === parentId,
          'The pending page does not match this import');
        const children = await bridge('/nodes/' + parentId + '/children?type=page');
        const matches = children.filter((child) => child.name === marker && child.parentId === parentId);
        assert(matches.length === 1 && nodeId.test(matches[0].id ?? ''),
          'A pending page could not be reconciled: ' + marker + '. Inspect the destination before starting a new import.');
        links[id].id = matches[0].id;
      }
      await saveJson(path, receipt);
    }
  }

  for (const entry of plan.inventory) {
    const row = links[entry.id];
    assert(row?.id && (apply || row.saved), 'Run apply before verifying the saved tree');
    const page = await readPlannedPage(output, entry);
    const actual = await bridge('/pages/' + row.id);
    assert(actual.page?.id === row.id && actual.page.parentId === row.parentId &&
      (actual.page.name === page.title || actual.page.name === row.marker),
    'The imported page was moved or renamed: ' + row.id);
    const content = toContent(page, row.id, links, target);
    const expected = fingerprint(content);
    if (apply && !row.saved) {
      const stored = fingerprint(actual.document?.content);
      assert(stored === expected || !Object.keys(actual.document?.content?.blocks ?? {}).length,
        'The imported page already has different content: ' + row.id);
      if (stored !== expected || actual.page.name !== page.title)
        await bridge('/pages/' + row.id, 'PATCH', { name: page.title, content });
    }
    if (!apply || row.saved) {
      assert(actual.page.name === page.title && Number(actual.document?.serverRevision) > 0 &&
        fingerprint(actual.document.content) === expected, 'Saved content differs from the plan: ' + row.id);
      continue;
    }
    await waitForRecordedPage(bridge, row.id, page.title, expected, delay);
    row.saved = true;
    row.sourceUrl = page.url;
    row.destinationUrl = pageUrl(target, row.id);
    row.differences = page.differences;
    await saveJson(path, receipt);
  }
  return { ...planSummary(plan), root: pageUrl(target, links[root].id), verified: plan.inventory.length };
}
