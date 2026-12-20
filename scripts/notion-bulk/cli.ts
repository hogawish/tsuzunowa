import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

import { z } from 'zod/v4';

import { notionLinkedRepairInputSchema } from '@colanode/core';

import {
  fingerprintZip,
  withArchive,
  type FingerprintedZip,
  type PendingZip,
} from './archive';
import {
  meta,
  putMeta,
  requireCheckedZip,
  saveHarvestCheckpoint,
  withCheckpoint,
} from './checkpoint';
import { deltaSchema, syncDelta } from './delta';
import { enrichDatabase, enrichmentSchema } from './enrich';
import {
  harvestParents,
  parentsFileSchema,
  type NotionKind,
} from './notion-parents';
import { archiveDatabaseId, harvestRows, rowsFileSchema } from './notion-rows';
import {
  buildPlan,
  planDifferences,
  type DatabaseColumnTypes,
  type PlanSummary,
} from './plan';
import {
  followupSelectionSchema,
  readFollowupCandidate,
  readLinkedRepairCandidate,
} from './repair-preview';
import {
  applyPlan,
  oversizedAttachments,
  progress,
  verifyPlan,
  withClient,
  type ApplyProgress,
} from './transfer';
import { clearZipCheck, withZipCheck } from './zip-check';
import { writeMigrationReport } from '../../.claude/skills/notion-to-tsuzunowa/migration-report.mjs';
import {
  notionFoldedIds,
  notionId,
  stem,
} from '../../packages/ui/src/lib/notion-import-html';

const id = z.string().regex(/^[a-z0-9]+$/);
const duration = (ms: number) => {
  const total = Math.round(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  return hours
    ? hours + 'h' + minutes + 'm'
    : minutes + 'm' + (total % 60) + 's';
};

const targetSchema = z.strictObject({
  apiUrl: z
    .string()
    .url()
    .transform((value) => {
      const url = new URL(value);
      if (
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        !['/', '/config'].includes(url.pathname) ||
        (url.protocol !== 'https:' &&
          !(
            url.protocol === 'http:' &&
            ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
          ))
      ) {
        throw new Error(
          'Specify the Tsuzunowa API origin over HTTPS or loopback HTTP.'
        );
      }
      return url.origin;
    }),
  workspaceId: id,
  userId: id,
  parentId: id,
});

const configSchema = z.strictObject({
  zip: z.string().refine(isAbsolute),
  output: z.string().refine(isAbsolute),
  title: z.string().trim().min(1).max(200).default('Notion import'),
  target: targetSchema,
  // Confirm the exact isolated test destination and accept that a failed
  // hash check can leave partially created nodes there.
  overlapZipHash: z
    .strictObject({
      isolatedTarget: targetSchema,
      confirmIsolated: z.boolean().default(false),
      acceptPartialNodes: z.boolean().default(false),
    })
    .optional(),
  batchSize: z.number().int().min(1).max(100).default(25),
  // How often apply says where it is. 0 turns the reports off.
  progressSeconds: z.number().int().min(0).max(3600).default(30),
  // How many attachments are in the air at once. One is the old behaviour.
  uploadConcurrency: z.number().int().min(1).max(16).default(4),
  // How many batches of nodes or document updates are in the air at once.
  // One is the old behaviour. The server answers each batch from a Postgres
  // pool of ten connections, so past about eight this waits on that pool.
  mutationConcurrency: z.number().int().min(1).max(8).default(4),
  maxEntries: z.number().int().positive().default(100_000),
  maxExpandedBytes: z
    .number()
    .int()
    .positive()
    .default(100 * 1024 ** 3),
  maxFileBytes: z.number().int().positive().optional(),
  parents: z.string().refine(isAbsolute).optional(),
  rows: z.string().refine(isAbsolute).optional(),
  // A title is weak evidence; the run says whether this archive needs it.
  pairRowsByTitle: z.boolean().default(false),
  sync: deltaSchema.optional(),
  enrichment: enrichmentSchema.optional(),
  repairPreview: z
    .union([
      followupSelectionSchema,
      z.strictObject({
        proposedOutput: z.string().refine(isAbsolute),
        tablePath: z.string().min(1).optional(),
      }),
    ])
    .optional(),
});

function write(value: unknown) {
  console.log(JSON.stringify(value, null, 2));
}

async function main() {
  const [action, path, ...flags] = process.argv.slice(2);
  const limitFlag = flags.find((flag) => flag.startsWith('--max-operations='));
  const limit = limitFlag?.match(/^--max-operations=([1-9]\d*)$/)?.[1];
  const deferFlag = '--defer-upload-verification';
  const deferUploadVerification = flags.includes(deferFlag);
  const overlap = flags.includes('--overlap-zip-hash');
  const recover = flags.includes('--confirm-zip-recovery');
  const repairAction = [
    'repair-preview',
    'repair-prepare',
    'repair-apply',
  ].includes(action ?? '');
  const approval = flags[0]?.match(/^--approve=([a-f0-9]{64})$/)?.[1];
  if (
    !path ||
    (overlap && recover) ||
    ![
      'plan',
      'apply',
      'status',
      'verify',
      'sync',
      'harvest',
      'enrich',
      'repair-preview',
      'repair-prepare',
      'repair-apply',
    ].includes(action ?? '') ||
    (action === 'repair-apply' && (!approval || flags.length !== 1)) ||
    (flags.length &&
      action !== 'repair-apply' &&
      !(
        ['sync', 'enrich'].includes(action ?? '') &&
        flags.length === 1 &&
        flags[0] === '--dry-run'
      ) &&
      !(
        action === 'apply' &&
        new Set(flags).size === flags.length &&
        flags.every(
          (flag) =>
            flag === deferFlag ||
            flag === '--overlap-zip-hash' ||
            flag === '--confirm-zip-recovery' ||
            (flag === limitFlag && limit && Number.isSafeInteger(Number(limit)))
        )
      ))
  ) {
    throw new Error(
      'Usage: npm run notion:bulk -w scripts -- plan|apply|status|verify|sync|harvest|enrich|repair-preview|repair-prepare|repair-apply /absolute/path/to/run.json [--max-operations=N] [--defer-upload-verification] [--overlap-zip-hash|--confirm-zip-recovery] [--dry-run] [--approve=SHA256]'
    );
  }

  const config = configSchema.parse(JSON.parse(await readFile(path, 'utf8')));
  const {
    zip,
    output,
    title,
    target,
    batchSize,
    maxEntries,
    maxExpandedBytes,
    maxFileBytes,
  } = config;
  if (overlap) {
    assert(
      config.overlapZipHash,
      '--overlap-zip-hash requires explicit overlapZipHash approval for an isolated test target.'
    );
    assert(
      config.overlapZipHash.confirmIsolated === true &&
        config.overlapZipHash.acceptPartialNodes === true,
      '--overlap-zip-hash requires confirmIsolated and acceptPartialNodes to both be true.'
    );
    assert.deepEqual(
      config.overlapZipHash.isolatedTarget,
      target,
      'The approved isolated target does not match the migration destination.'
    );
  }
  const limits = { maxEntries, maxExpandedBytes };
  const selection = {
    format: 1,
    zip,
    title,
    target,
    limits,
    maxFileBytes: maxFileBytes ?? null,
  };
  const options = { selection, sha256: '' };
  let archiveSource: FingerprintedZip | undefined;
  let pendingSource: Omit<PendingZip, 'expectedSha256'> | undefined;
  if (action === 'plan' || action === 'apply' || repairAction) {
    const source = await realpath(zip);
    const before = await stat(source);
    assert(before.isFile(), 'ZIP must be a regular file.');
    // Reading the archive end to end takes a quarter of an hour on a large
    // export. A destination that will not let us in should be found out
    // before that wait, not after it.
    if (action === 'apply') await withClient(target, true, async () => {});
    if (overlap) {
      pendingSource = { path: source, identity: before };
    } else {
      archiveSource = await fingerprintZip(source, before);
      options.sha256 = archiveSource.sha256;
    }
  }

  if (repairAction) {
    const repair = config.repairPreview;
    assert(repair, 'Configure repairPreview.');
    if ('kind' in repair) {
      const found = await readFollowupCandidate(output, repair, options);
      if (action === 'repair-preview') return write(found);
      assert(
        'candidate' in found,
        'Choose the record or batch from the offline preview before preparing a repair.'
      );
      const result = await withClient(target, false, async (client) => {
        const response = await client.repairFollowup(found.candidate, approval);
        if (!approval) return { ...response, source: found.source };
        const readback = await client.repairFollowup(found.candidate);
        assert.equal(
          readback.status,
          'already-applied',
          'Could not verify the saved repair.'
        );
        assert.equal(
          readback.operationId,
          response.operationId,
          'The saved repair operation differs.'
        );
        if (found.candidate.kind === 'column') {
          const rowResults = z.array(
            z.object({
              recordId: z.string(),
              status: z.string(),
              value: z.unknown().optional(),
            })
          );
          const before = rowResults.parse(response.details.rows);
          const after = new Map(
            rowResults
              .parse(readback.details.rows)
              .map((row) => [row.recordId, row])
          );
          for (const proposed of before) {
            if (proposed.status === 'skipped') continue;
            const saved = after.get(proposed.recordId);
            assert.equal(
              saved?.status,
              'already-set',
              'A repaired cell could not be confirmed.'
            );
            assert.deepEqual(
              saved.value,
              proposed.value,
              'A repaired cell differs from the approved value.'
            );
          }
        }
        // Use the post-commit state in the report and omit full body copies.
        const {
          sourceBody: _,
          currentTargetBody: __,
          proposedBlocks: ___,
          ...details
        } = readback.details;
        return {
          ...readback,
          status: response.status,
          details,
          verified: true,
        };
      });
      if (approval) {
        const report = join(
          output,
          'migration-report.repair-' + result.operationId + '.json'
        );
        await writeFile(
          report,
          JSON.stringify({ ...result, source: found.source }, null, 2) + '\n',
          { mode: 0o600 }
        );
      }
      return write(result);
    }
    const found = await readLinkedRepairCandidate(
      output,
      repair.proposedOutput,
      repair.tablePath,
      options
    );
    if (action === 'repair-preview') return write(found);
    assert(
      found.status === 'candidate',
      'Select one table with repairPreview.tablePath.'
    );
    const {
      pageId,
      blockId,
      oldCopyId,
      sourceDatabaseId,
      name,
      selection,
      columns,
      rows,
    } = found;
    const candidate = notionLinkedRepairInputSchema.parse({
      pageId,
      blockId,
      oldCopyId,
      sourceDatabaseId,
      name,
      selection,
      columns,
      rows,
    });
    const result = await withClient(target, false, async (client) => {
      const response = await client.linkedRepair(candidate, approval);
      if (!approval) return response;
      // Fetch through the normal read-only preview again after commit.
      const readback = await client.linkedRepair(candidate);
      assert.equal(
        readback.status,
        'already-applied',
        'Could not verify the saved repair.'
      );
      assert.equal(
        readback.viewId,
        response.viewId,
        'The saved repair view differs.'
      );
      assert.deepEqual(
        readback.view,
        response.view,
        'The saved view differs from the approved repair.'
      );
      return { ...readback, status: response.status, verified: true };
    });
    if (approval) {
      const report = join(
        output,
        'migration-report.repair-' + result.viewId + '.json'
      );
      await writeFile(
        report,
        JSON.stringify({ ...result, source: found.source }, null, 2) + '\n',
        { mode: 0o600 }
      );
    }
    return write(result);
  }

  await withCheckpoint(output, async (db) => {
    const pendingZipCheck = meta<string>(db, 'pendingZipCheck');
    if (recover) assert(pendingZipCheck, 'No ZIP check requires recovery.');
    else if (action !== 'status') requireCheckedZip(db);
    const originalSummary = meta<PlanSummary>(db, 'summary');
    const summary = originalSummary && {
      ...originalSummary,
      largeDocuments: originalSummary.largeDocuments ?? [],
      oversizedFiles: originalSummary.oversizedFiles ?? [],
      deepestNesting: originalSummary.deepestNesting ?? null,
      nestingFailures: originalSummary.nestingFailures ?? [],
      rowBodyDifferences: originalSummary.rowBodyDifferences ?? [],
      fieldFallbacks: originalSummary.fieldFallbacks ?? [],
      notionBoundRows: originalSummary.notionBoundRows ?? 0,
      ambiguousFolderParents: originalSummary.ambiguousFolderParents ?? [],
      unresolvedParents: originalSummary.unresolvedParents ?? [],
      blockedDocuments: originalSummary.blockedDocuments ?? 0,
    };
    const saved = meta<typeof options>(db, 'binding');
    if (summary || action !== 'plan') {
      assert(summary && saved, 'Run plan first.');
      assert.deepEqual(
        saved.selection,
        selection,
        'ZIP selection or destination changed. Use the original configuration.'
      );
      if (options.sha256)
        assert.equal(
          options.sha256,
          saved.sha256,
          'The ZIP changed since planning.'
        );
    }

    const report = (
      plan: PlanSummary,
      phase: 'plan' | 'verify',
      sha256: string
    ) =>
      writeMigrationReport(output, {
        phase,
        status:
          phase === 'verify'
            ? 'verified'
            : plan.blockedDocuments
              ? 'blocked'
              : 'planned',
        mode: 'zip',
        runner: 'bulk',
        source: { sha256 },
        destination: {
          workspaceId: target.workspaceId,
          parentId: target.parentId,
          ...(phase === 'verify' && { rootId: plan.rootId }),
        },
        counts: {
          pages: plan.pages,
          databases: plan.databases,
          records: plan.records,
          attachments: plan.attachments,
        },
        databaseColumnTypes: meta<DatabaseColumnTypes[]>(
          db,
          'database-column-types'
        ),
        rowBodyAssignments: {
          notionApi: plan.notionBoundRows ?? 0,
          title: plan.titlePairedRows ?? 0,
        },
        differences: planDifferences(plan),
      });

    if (action === 'plan') {
      if (summary) {
        await report(summary, 'plan', options.sha256);
        return write({
          phase: 'planned',
          zipSha256: options.sha256,
          ...summary,
        });
      }
      putMeta(db, 'binding', options);
      // Parents harvested from Notion, when the workspace was still there.
      const harvested = config.parents
        ? parentsFileSchema.parse(
            JSON.parse(await readFile(config.parents, 'utf8'))
          )
        : undefined;
      const notionParents = new Map(Object.entries(harvested?.parents ?? {}));
      const notionRows = config.rows
        ? rowsFileSchema.parse(JSON.parse(await readFile(config.rows, 'utf8')))
        : undefined;
      assert(archiveSource, 'Missing ZIP fingerprint.');
      const result = await withArchive(
        archiveSource,
        output,
        limits,
        (archive) =>
          buildPlan(
            db,
            archive,
            target.workspaceId,
            target.parentId,
            title,
            maxFileBytes,
            notionParents,
            config.pairRowsByTitle,
            notionRows
          )
      );
      await report(result, 'plan', options.sha256);
      return write({ phase: 'planned', zipSha256: options.sha256, ...result });
    }

    if (action === 'status')
      return write({
        pendingZipCheck,
        rootId: summary!.rootId,
        ...progress(db),
        ...(pendingZipCheck && { complete: false }),
        blockedDocuments: summary!.blockedDocuments,
        verification: meta(db, 'verification') ?? null,
      });

    if (action === 'harvest') {
      const token = process.env.NOTION_TOKEN;
      assert(
        token,
        'Set NOTION_TOKEN to a Notion integration that can read the exported pages.'
      );
      // Only the items the archive could not place are worth asking about.
      const unresolved = new Set([
        ...summary!.unresolvedParents,
        ...summary!.ambiguousFolderParents,
      ]);
      const rows = db
        .prepare('SELECT path, parent_id, attrs, source_id FROM nodes')
        .all() as {
        path: string;
        parent_id: string;
        attrs: string;
        source_id: string | null;
      }[];
      const items = new Map<string, { id: string; kind: NotionKind }>();
      // Where the walk is allowed to stop: an archive page, which is the
      // one kind of node that lists whatever is under it. A database shows
      // its rows and views, a record shows its own document, and neither
      // puts a child on any screen, so an ancestor that is one of those is
      // passed over and the asking carries on above it. Notion calls a
      // database row a page, so its word is not enough here; the archive's
      // own reading of the file is what the plan will go by.
      const placeable = new Set<string>();
      const knownKinds = new Map<string, NotionKind>();
      for (const row of rows) {
        if (!/\.(html?|md|csv)$/i.test(row.path)) continue;
        const type = (JSON.parse(row.attrs) as { type?: string }).type;
        const kind: NotionKind = type === 'database' ? 'database' : 'page';
        const own =
          type === 'database'
            ? (row.source_id ?? archiveDatabaseId(row.path))
            : notionId(stem(row.path));
        if (own) knownKinds.set(own, kind);
        if (own && type === 'page') placeable.add(own);
        // The owners folded into this name have no row of their own, so no
        // row is ever unresolved on their behalf. Collect them from every
        // path, before the filter, or the walk up the parents still ends at
        // the first one.
        for (const owner of notionFoldedIds(stem(row.path)))
          if (!items.has(owner))
            items.set(owner, { id: owner, kind: 'unknown' });
        if (row.parent_id !== summary!.rootId && !unresolved.has(row.path))
          continue;
        if (own) items.set(own, { id: own, kind });
      }
      for (const [id, item] of items)
        item.kind = knownKinds.get(id) ?? item.kind;
      const asked = new Set(items.keys());
      const file = join(output, 'notion-parents.json');
      // Hours of reading, kept where a second run can pick it up.
      const earlier = existsSync(file)
        ? parentsFileSchema.parse(JSON.parse(await readFile(file, 'utf8')))
        : undefined;
      const ask = (
        round: { id: string; kind: NotionKind }[],
        resume: typeof earlier
      ) =>
        harvestParents({
          items: round,
          token,
          resume,
          refresh: new Set(
            round
              .filter(
                ({ id, kind }) =>
                  kind === 'unknown' &&
                  !placeable.has(id) &&
                  resume?.parents[id] &&
                  !resume.parents[id]!.title &&
                  !resume.parents[id]!.objectKind
              )
              .map(({ id }) => id)
          ),
          save: (progress) => saveHarvestCheckpoint(file, progress),
          onProgress: (done, total) => {
            if (done % 100 === 0 || done === total)
              process.stderr.write(`Read ${done}/${total} Notion parents.\n`);
          },
        });
      let harvested = await ask([...items.values()], earlier);
      // An answer can name an ancestor the archive has no file for, or one it
      // holds as a database, which shows only its own rows and views. Nothing
      // placed under either can be reached, so a usable owner is further up.
      // One round of asking only ever climbs one level, so keep going until
      // the answers stop naming an ancestor that has not been asked about.
      let frontier = [...items.keys()];
      for (let round = 2; ; round++) {
        const next: { id: string; kind: NotionKind }[] = [];
        for (const id of frontier) {
          const parent = harvested.parents[id]?.parent;
          if (!parent || asked.has(parent)) continue;
          if (placeable.has(parent)) continue;
          asked.add(parent);
          // Nothing in the archive says what an unexported ancestor is, so
          // it is asked about as a block, which answers for either.
          next.push({ id: parent, kind: knownKinds.get(parent) ?? 'unknown' });
        }
        if (!next.length) break;
        process.stderr.write(
          `Following ${next.length} more Notion ancestors (round ${round}).\n`
        );
        harvested = await ask(next, harvested);
        frontier = next.map(({ id }) => id);
      }
      await saveHarvestCheckpoint(file, harvested);

      // A row body the archive could not place needs its database's rows:
      // the row IDs are what tell the bodies apart, and a database answers
      // for all of its rows at once.
      const wanted = new Set<string>();
      for (const difference of summary!.rowBodyDifferences ?? []) {
        const owner = difference.databasePath
          ? archiveDatabaseId(difference.databasePath)
          : notionId(stem(difference.path));
        if (!owner) continue;
        const placed = difference.databasePath
          ? owner
          : harvested.parents[owner]?.kind === 'database'
            ? harvested.parents[owner]!.parent
            : undefined;
        if (placed) wanted.add(placed);
      }
      const rowsFile = join(output, 'notion-rows.json');
      const earlierRows = existsSync(rowsFile)
        ? rowsFileSchema.parse(JSON.parse(await readFile(rowsFile, 'utf8')))
        : undefined;
      const harvestedRows = await harvestRows({
        databases: [...wanted],
        token,
        resume: earlierRows,
        save: (progress) => saveHarvestCheckpoint(rowsFile, progress),
        onProgress: (done: number, total: number) => {
          if (done % 10 === 0 || done === total)
            process.stderr.write(`Read ${done}/${total} Notion databases.\n`);
        },
      });
      await saveHarvestCheckpoint(rowsFile, harvestedRows);
      return write({
        phase: 'harvested',
        file,
        asked: asked.size,
        resolved: Object.keys(harvested.parents).length,
        missing: harvested.missing.length,
        rowsFile,
        databasesAsked: wanted.size,
        rowsRead: Object.values(harvestedRows.databases).reduce<number>(
          (total, database) => total + database.rows.length,
          0
        ),
        databasesMissing: harvestedRows.missing.length,
      });
    }

    if (action === 'sync') {
      const sync = config.sync;
      assert(sync, 'Set sync in the ZIP run configuration.');
      const result = await withClient(target, true, (client) =>
        syncDelta(db, client, target, sync, output, flags.includes('--dry-run'))
      );
      if (!result.complete && !result.paused) process.exitCode = 2;
      return write(result);
    }

    if (action === 'enrich') {
      const enrichment = config.enrichment;
      assert(enrichment, 'Set enrichment in the ZIP run configuration.');
      const dryRun = flags.includes('--dry-run');
      return write(
        await withClient(target, !dryRun, (client) =>
          enrichDatabase(db, client, target, enrichment, output, dryRun)
        )
      );
    }

    assert(
      !summary!.blockedDocuments,
      'Some documents cannot be migrated without loss. Review largeDocuments and nestingFailures in the plan before applying.'
    );

    if (action === 'verify') {
      const verified = await withClient(target, false, (client) =>
        verifyPlan(db, client, target, summary!.rootId)
      );
      putMeta(db, 'verification', verified);
      await report(summary!, 'verify', saved!.sha256);
      return write({ phase: 'verified', rootId: summary!.rootId, ...verified });
    }

    const started = Date.now();
    const announce = (state: ApplyProgress) => {
      const left =
        state.remainingMs === null ? 'unknown' : duration(state.remainingMs);
      console.error(
        state.phase +
          ' ' +
          state.done.toLocaleString() +
          '/' +
          state.total.toLocaleString() +
          ' (' +
          (state.total ? Math.floor((state.done / state.total) * 100) : 100) +
          '%) elapsed ' +
          duration(Date.now() - started) +
          ' remaining ' +
          left +
          (state.rateLimitWaits
            ? ' rate-limited ' +
              state.rateLimitWaits +
              ' times, waiting ' +
              duration(state.rateLimitWaitMs)
            : '')
      );
    };
    let interrupted = false;
    const stop = () => {
      interrupted = true;
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
      let rateLimit = { waits: 0, waitMs: 0 };
      const operations = await withClient(target, true, async (client) => {
        const refused = oversizedAttachments(db, client.maxFileSize);
        const listing = join(output, 'oversized-attachments.json');
        if (refused.length || existsSync(listing)) {
          await writeFile(
            listing,
            JSON.stringify(
              {
                maxFileSize: client.maxFileSize?.toString() ?? null,
                count: refused.length,
                bytes: refused.reduce((sum, row) => sum + row.size, 0),
                files: refused,
              },
              null,
              2
            )
          );
        }
        if (refused.length) {
          throw new Error(
            refused.length +
              ' attachments are larger than this workspace accepts (' +
              client.maxFileSize +
              ' bytes), the largest being ' +
              refused[0]!.size +
              '. The server refuses each of them, and no retry changes that, so the run would stop once it reached the first. They are listed in ' +
              listing +
              '. Raise the authorised workspace limit and resume this checkpoint, or review a new plan with maxFileBytes before importing.'
          );
        }
        // With no nodes left there is nothing to overlap. Keep strict resume
        // semantics, including rebuilding missing or corrupt cached parts.
        if (
          pendingSource &&
          !db.prepare('SELECT 1 FROM nodes WHERE created=0 LIMIT 1').get()
        ) {
          archiveSource = await fingerprintZip(
            pendingSource.path,
            pendingSource.identity
          );
          assert.equal(
            archiveSource.sha256,
            saved!.sha256,
            'The ZIP changed since planning.'
          );
          pendingSource = undefined;
        }
        const source = pendingSource
          ? { ...pendingSource, expectedSha256: saved!.sha256 }
          : archiveSource;
        assert(source, 'Missing ZIP fingerprint.');
        const done = await withArchive(
          source,
          output,
          limits,
          async (archive) => {
            const run = (failed?: () => boolean, wait?: () => Promise<void>) =>
              applyPlan(
                db,
                client,
                archive,
                batchSize,
                () => interrupted || !!failed?.(),
                limit ? Number(limit) : undefined,
                deferUploadVerification,
                config.uploadConcurrency,
                config.mutationConcurrency,
                config.progressSeconds ? announce : undefined,
                config.progressSeconds * 1000,
                undefined, // clock
                undefined, // retry delays
                wait
              );
            if ('expectedSha256' in source) {
              console.error(
                'Checking ZIP SHA-256 during node creation. A failed check requires manual review.'
              );
              return withZipCheck(db, source, run);
            }
            // The normal fingerprint comparison and all part checks passed.
            if (recover) clearZipCheck(db);
            return run();
          }
        );
        rateLimit = {
          waits: client.rateLimitWaits,
          waitMs: client.rateLimitWaitMs,
        };
        return done;
      });
      const state = progress(db);
      write({
        phase: state.complete ? 'applied' : 'paused',
        rootId: summary!.rootId,
        operations,
        ...state,
        rateLimitWaits: rateLimit.waits,
        rateLimitWaitSeconds: Math.round(rateLimit.waitMs / 1000),
      });
    } finally {
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
    }
  });
}

process.umask(0o077);
main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Migration failed.');
  process.exitCode = 1;
});
