// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';
import { preparePageLinks, verifyPageLinks } from './page-links.mjs';
import { recordMigration } from './ledger.mjs';
import { writeMigrationReport } from './migration-report.mjs';
import { comparePages } from './visual.mjs';

const [action, configPath] = process.argv.slice(2);
assert(['plan', 'apply', 'verify'].includes(action) && configPath,
  'Usage: node run.mjs plan|apply|verify config.json');
const config = JSON.parse(await fs.readFile(configPath, 'utf8'));
const { zip, output, workspaceId, parentId, userId: expectedUserId, visual, ledgerParentId } = config;
let userId;
const web = new URL(config.web).origin;
const apiConfig = new URL(config.apiConfig);
const email = process.env.NOTION_MIGRATION_EMAIL;
const password = process.env.NOTION_MIGRATION_PASSWORD;
assert(email && password, 'Set the authorized login through environment variables');
assert(apiConfig.pathname === '/config' && !apiConfig.username && !apiConfig.password &&
  !apiConfig.search && !apiConfig.hash && ['http:', 'https:'].includes(apiConfig.protocol),
  'Use a Tsuzunowa /config URL');
assert(['http:', 'https:'].includes(new URL(web).protocol), 'Use a Tsuzunowa Web origin');
assert([workspaceId, parentId].every((id) => typeof id === 'string' && /^[a-z0-9]+$/.test(id)),
  'Expected Tsuzunowa workspace and page IDs');
if (expectedUserId !== undefined) {
  assert(typeof expectedUserId === 'string' && /^[a-z0-9]+$/.test(expectedUserId),
    'Expected a Tsuzunowa workspace user ID');
}
if (ledgerParentId !== undefined) {
  assert(typeof ledgerParentId === 'string' && /^[a-z0-9]+pg$/.test(ledgerParentId) &&
    ledgerParentId !== parentId, 'Set the ledger to a separate existing Tsuzunowa page');
}
assert(path.isAbsolute(zip) && path.isAbsolute(output), 'Use absolute ZIP and output paths');
assert((await fs.stat(zip)).size <= 256 * 1024 * 1024, 'ZIP exceeds the importer limit');
const archive = await fs.readFile(zip);
const sha256 = createHash('sha256').update(archive).digest('hex');
const target = web + '/' + workspaceId + '/' + parentId;
await fs.mkdir(output, { recursive: true });
const planFile = path.join(output, 'plan.json');
const receiptFile = path.join(output, 'import.json');
const writeJson = (file, data, flags = {}) =>
  fs.writeFile(file, JSON.stringify(data) + '\n', flags);
const readJson = async (file) => JSON.parse(await fs.readFile(file, 'utf8'));
const priorPlan = action === 'plan' ? null : await readJson(planFile);
if (priorPlan) assert(priorPlan.linkPlan, 'Run plan again to index the ZIP page links');
const priorImport = action === 'verify' ? await readJson(receiptFile) : null;
if (priorImport) {
  assert(priorImport.rootId && /^[a-z0-9]+$/.test(priorImport.rootId), 'No imported root to verify');
}

const channel = process.env.NOTION_MIGRATION_BROWSER ?? (process.platform === 'win32' ? 'msedge' : undefined);
const browser = await chromium.launch({ channel, headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1360, height: 960 } });
  page.setDefaultTimeout(20000);
  await page.goto(web + '/');
  await page.getByText('Add a new server', { exact: true }).click();
  await page.getByRole('textbox').fill(apiConfig.href);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  const cfg = await page.request.get(apiConfig.href, { maxRedirects: 0 });
  assert(cfg.ok(), 'Failed to read selected server config');
  const { name, version, sha } = await cfg.json();
  await page.getByText(name, { exact: true }).click();
  await page.getByPlaceholder('hi@example.com').fill(email);
  await page.getByPlaceholder('********').fill(password);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  await page.getByText('Spaces', { exact: true }).waitFor();
  const identity = await page.evaluate(async () => {
    return window.colanode.executeQuery({ type: 'workspace.list' });
  });
  const matches = identity.filter((row) => row.workspaceId === workspaceId &&
    (expectedUserId === undefined || row.userId === expectedUserId));
  assert(matches.length === 1 && /^[a-z0-9]+$/.test(matches[0].userId),
    'Connected account does not match the requested workspace user');
  userId = matches[0].userId;
  const selection = { sha256, web, apiConfig: apiConfig.href, workspaceId, parentId, userId,
    ...(ledgerParentId ? { ledgerParentId } : {}) };
  if (priorPlan) assert.deepEqual(priorPlan.selection, selection, 'ZIP, target, or identity changed since plan');
  if (priorImport) assert.deepEqual(priorImport.selection, selection, 'Import receipt does not match this run');

  if (action === 'verify') {
    const result = await verifyImport(page, priorImport, [version, sha].filter(Boolean).join(' / ') || 'Unknown');
    await writeJson(path.join(output, 'verification.json'), result);
    console.log(JSON.stringify(result.summary));
    if (!result.summary.countsMatch || result.summary.danglingInternalLinks ||
        result.summary.pageLinks.verified !== result.summary.pageLinks.expected ||
        result.summary.pageLinks.outsideZip ||
        result.summary.ledger?.unmapped ||
        result.summary.visual?.imagesMatch === false) process.exitCode = 2;
  } else {
    const prepared = await preparePageLinks(page, archive);
    if (priorPlan) assert.deepEqual(prepared.plan, priorPlan.linkPlan, 'Page link plan changed');
    await page.goto(target);
    await page.getByRole('button', { name: 'Page settings', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Import from Notion' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Notion export ZIP').setInputFiles({
      name: path.basename(zip), mimeType: 'application/zip', buffer: prepared.archive,
    });
    const importButton = dialog.getByRole('button', { name: 'Import as new pages' });
    await importButton.or(dialog.getByRole('alert')).first().waitFor();
    if (await dialog.getByRole('alert').count()) throw new Error('The existing importer rejected the ZIP');
    const overview = dialog.locator('p').filter({ hasText: /\d+ pages · \d+ databases/ });
    const countsText = await overview.innerText();
    const hierarchy = JSON.parse((await overview.getAttribute('data-notion-import-hierarchy')) ?? 'null');
    const [, pages, databases, rows, images, other = 0] = countsText.match(
      /(\d+) pages · (\d+) databases · (\d+) rows · (\d+) images(?: · (\d+) attachments)?/
    );
    const counts = { pages: +pages, databases: +databases, rows: +rows, attachments: +images + +other };
    const warnings = await dialog.locator('div.space-y-2 > p.text-muted-foreground').allTextContents();
    const summary = { destination: target, counts, warnings: warnings.length,
      warningSample: warnings.slice(0, 2).map((text) => text.slice(0, 160)),
      pageLinks: { expected: prepared.plan.links.length, outsideZip: prepared.plan.unresolved.length } };
    if (action === 'plan') {
      const plan = { selection, counts, warnings, linkPlan: prepared.plan, ...(hierarchy && { hierarchy }) };
      await writeJson(planFile, plan);
      await reportZipMigration(plan);
      console.log(JSON.stringify(summary));
    } else {
      assert.deepEqual(counts, priorPlan.counts, 'Import preview differs from the plan');
      assert.deepEqual(warnings, priorPlan.warnings, 'Import warnings differ from the plan');
      if (priorPlan.hierarchy) assert.deepEqual(hierarchy, priorPlan.hierarchy, 'Import hierarchy differs from the plan');
      // A pending receipt prevents duplicate writes after an ambiguous interruption.
      await writeJson(receiptFile, { selection, state: 'pending' }, { flag: 'wx' });
      await importButton.click();
      const resultLink = dialog.getByRole('link', { name: /Open (partially )?imported pages/ });
      await resultLink.waitFor({ timeout: 15 * 60 * 1000 });
      const link = new URL(await resultLink.getAttribute('href'), web);
      const complete = await resultLink.textContent() === 'Open imported pages';
      assert(link.origin === web && link.pathname.startsWith('/' + workspaceId + '/'));
      const rootId = link.pathname.split('/').at(-1);
      let state = complete ? 'awaiting-server' : 'partial';
      await writeJson(receiptFile, { selection, state, rootId });
      if (complete && await waitForServer(page, rootId)) {
        state = 'server-saved';
        await writeJson(receiptFile, { selection, state, rootId });
      }
      console.log(JSON.stringify({ root: link.href, state }));
      if (state !== 'server-saved') process.exitCode = 2;
    }
  }
} finally {
  await browser.close();
}

async function reportZipMigration(plan, verification) {
  const mapping = verification?.mapping;
  const sourceUrls = new Map(plan.linkPlan.pages.map(({ file, sourceUrl }) => [file, sourceUrl]));
  function difference(code, file) {
    const id = mapping?.get(file);
    return {
      code,
      source: { path: file, url: sourceUrls.get(file) ?? undefined },
      destination: id ? { id, url: web + '/' + workspaceId + '/' + id } : undefined,
    };
  }
  const summary = verification?.summary;
  const { pages, databases, rows, attachments } = summary?.counts ?? plan.counts;
  const missing = verification?.missing ?? [];
  const checks = [
    ...(summary?.countsMatch === false ? [{ code: 'incomplete-readback' }] : []),
    ...(summary?.danglingInternalLinks ? [{ code: 'dangling-link', count: summary.danglingInternalLinks }] : []),
    ...(summary?.ledger?.unmapped ? [{ code: 'unmapped-ledger-item', count: summary.ledger.unmapped }] : []),
    ...(summary?.visual?.imagesMatch === false ? [{ code: 'image-mismatch' }] : []),
  ];
  await writeMigrationReport(output, {
    mode: 'zip', runner: 'browser', phase: verification ? 'verify' : 'plan',
    status: verification ? (checks.length || missing.length ? 'incomplete' : 'verified') : 'planned',
    source: { sha256 },
    destination: { workspaceId, parentId, rootId: verification?.rootId, url: summary?.root ?? target },
    counts: { pages, databases, records: rows, attachments },
    differences: [
      ...plan.warnings.map((message) => ({ code: 'zip-warning', message })),
      ...(plan.hierarchy ?? []).filter(({ parent }) => parent === '#unresolved-parents')
        .map(({ file }) => difference('parent-unresolved', file)),
      ...plan.linkPlan.pages.flatMap(({ file, differences }) => differences.map((code) => difference(code, file))),
      ...plan.linkPlan.unresolved.map(({ from }) => difference('outside-zip', from)),
      ...missing.map(({ from }) => difference('missing-link', from)),
      ...checks,
    ],
  });
}

async function verifyImport(page, receipt, appBuild) {
  const rootUrl = web + '/' + workspaceId + '/' + receipt.rootId;
  await page.goto(rootUrl);
  await page.getByText('Spaces', { exact: true }).first().waitFor();
  const { counts, countsMatch, danglingInternalLinks, internalLinks, details, imagePages } =
    await inspectTree(page, receipt.rootId);
  const pageLinks = verifyPageLinks(priorPlan.linkPlan, receipt.rootId, details, internalLinks, priorPlan.hierarchy);
  const summary = { root: rootUrl, serverReadback: true, counts, countsMatch, internalLinks: internalLinks.length,
    danglingInternalLinks, pageLinks: pageLinks.summary };
  const report = { summary, expectedCounts: priorPlan.counts, details, references: internalLinks,
    missingPageLinks: pageLinks.missing, linksOutsideZip: priorPlan.linkPlan.unresolved };
  if (ledgerParentId) {
    const skillHash = createHash('sha256');
    for (const file of ['run.mjs', 'page-links.mjs', 'ledger.mjs', 'migration-report.mjs']) {
      skillHash.update(await fs.readFile(new URL(file, import.meta.url)));
    }
    const result = await recordMigration({
      web, workspaceId, parentId: ledgerParentId, rootId: receipt.rootId,
      plan: priorPlan.linkPlan, result: { ...report, linkVerification: pageLinks }, appBuild,
      skillBuild: skillHash.digest('hex'),
      read: (id) => readExport(page, id, 0),
      create: (id, attributes) => createNode(page, id, attributes),
      find: (id) => findLocalNode(page, id),
    });
    summary.ledger = result.summary;
    report.ledgerEntries = result.entries;
  }
  let comparison;
  if (visual) {
    const samples = details.filter((node) => node.kind === 'page' && node.name === visual.targetName);
    assert.equal(samples.length, 1, 'Visual target page name must match one imported page');
    await writeJson(path.join(output, 'verification.json'), report);
    comparison = await comparePages(browser, page, {
      archive, sourcePath: visual.sourcePath, output,
      targetUrl: web + '/' + workspaceId + '/' + samples[0].id,
      expectDestImage: imagePages.includes(samples[0].id),
    });
  }
  summary.visual = comparison ?? null;
  await reportZipMigration(priorPlan, { rootId: receipt.rootId, summary, mapping: pageLinks.mapped, missing: pageLinks.missing });
  return report;
}

async function waitForServer(page, rootId) {
  const deadline = Date.now() + 90000;
  do {
    const report = await inspectTree(page, rootId).catch((error) => {
      if (error.message.endsWith('Export content is unavailable.')) return null;
      throw error;
    });
    if (report?.countsMatch && !report.danglingInternalLinks &&
        !verifyPageLinks(priorPlan.linkPlan, rootId, report.details, report.internalLinks, priorPlan.hierarchy).missing.length) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  } while (Date.now() < deadline);
  return false;
}

async function inspectTree(page, rootId) {
  const counts = { pages: 0, databases: 0, rows: 0, attachments: 0 };
  const queue = [{ id: rootId, parent: null }];
  const seen = new Set();
  const details = [];
  const internalLinks = [];
  const imagePages = [];
  for (const { id, parent } of queue) {
    if (seen.has(id)) continue;
    seen.add(id);
    let offset = 0;
    let first = true;
    let snapshot;
    do {
      snapshot = await readExport(page, id, offset);
      if (first) {
        first = false;
        if (id !== rootId) {
          const key = { page: 'pages', database: 'databases', record: 'rows' }[snapshot.kind];
          if (key) counts[key]++;
        }
        counts.attachments += snapshot.files.length;
        if (snapshot.files.some((file) => file.subtype === 'image')) imagePages.push(id);
        const bodySha256 = createHash('sha256').update(JSON.stringify(snapshot.content)).digest('hex');
        const blocks = Object.values(snapshot.content?.blocks ?? {});
        const columnsByParent = new Map();
        for (const { type, parentId } of blocks) {
          if (type === 'column') columnsByParent.set(parentId, (columnsByParent.get(parentId) ?? 0) + 1);
        }
        const columnCounts = blocks.filter((block) => block.type === 'columnList')
          .map(({ id }) => columnsByParent.get(id) ?? 0).sort((a, b) => a - b);
        details.push({ id, parent, name: snapshot.name, kind: snapshot.kind, bodySha256,
          ...(columnCounts.length ? { columnCounts } : {}) });
        for (const block of blocks) {
          // Tsuzunowa uses the linked node ID as the stored block ID for these widgets.
          if (['page', 'database'].includes(block.type)) {
            internalLinks.push({ from: id, to: block.id, kind: block.type });
          }
          let previousHref;
          for (const part of block.content ?? []) {
            const href = part.marks?.find((mark) => mark.type === 'link')?.attrs?.href;
            const continued = href === previousHref;
            previousHref = href;
            if (typeof href !== 'string' || continued) continue;
            if (href.startsWith('import:')) internalLinks.push({ from: id, to: href, kind: 'unresolved' });
            const url = URL.canParse(href, web) ? new URL(href, web) : null;
            if (url?.origin === web && url.pathname.startsWith('/' + workspaceId + '/')) {
              internalLinks.push({ from: id, to: url.pathname.split('/').at(-1), kind: 'link' });
            }
          }
        }
      }
      queue.push(...snapshot.children.map((child) => ({ id: child.id, parent: id })));
      offset = snapshot.nextOffset;
    } while (offset !== null);
  }
  const countsMatch = Object.keys(counts).every((key) => counts[key] === priorPlan.counts[key]);
  const danglingInternalLinks = internalLinks.filter((link) => !seen.has(link.to)).length;
  return { counts, countsMatch, internalLinks,
    danglingInternalLinks, details, imagePages };
}

async function findLocalNode(page, nodeId) {
  const matches = await page.evaluate(({ userId, nodeId }) => window.colanode.executeQuery({
    type: 'node.list', userId, filters: [{ field: ['id'], operator: 'in', value: [nodeId] }], sorts: [], limit: 1,
  }), { userId, nodeId });
  return matches[0] ?? null;
}

async function createNode(page, nodeId, attributes) {
  const result = await page.evaluate((args) => window.colanode.executeMutation({
    type: 'node.create', ...args,
  }), { userId, nodeId, attributes });
  if (!result.success) throw new Error('Could not save the migration ledger: ' + result.error?.message);
}

async function readExport(page, pageId, offset) {
  const result = await page.evaluate(({ pageId, offset, userId }) =>
    window.colanode.executeMutation({ type: 'page.share', action: 'read-export', pageId, offset, userId }),
  { pageId, offset, userId });
  if (result.success && result.output.action === 'read-export') return result.output.snapshot;
  throw new Error('Could not read node ' + pageId + ' from the server: ' +
    (result.error?.message ?? 'Unexpected response'));
}
