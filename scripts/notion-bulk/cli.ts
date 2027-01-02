import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { performance } from 'node:perf_hooks';

import { z } from 'zod/v4';

import { notionLinkedRepairInputSchema } from '@colanode/core';

import {
  archiveTiming,
  fingerprintZip,
  listedParts,
  withArchive,
  type FingerprintedZip,
  type PendingZip,
  type ArchiveFile,
} from './archive';
import {
  archiveSetHash,
  withArchiveSet,
  type ArchiveSetLayout,
  type ArchiveSource,
} from './archive-set';
import {
  clearPlan,
  commit,
  hasMigrationWrites,
  meta,
  putMeta,
  requireCheckedZip,
  requireCompletedPlan,
  requireConsistentSources,
  type SkippedZipChecks,
  unverifiedZipChecks,
  withCheckpoint,
} from './checkpoint';
import { deltaSchema, syncDelta } from './delta';
import { bindDestination, portablePlan } from './destination';
import { enrichDatabase, enrichmentSchema } from './enrich';
import { enrichDatabases, enrichmentListSchema } from './enrich-all';
import { harvestForPlan } from './harvest';
import { parentsFileSchema } from './notion-parents';
import { rowsFileSchema } from './notion-rows';
import { readNotionValues } from './notion-values';
import {
  buildPlan,
  planDifferences,
  type DatabaseColumnTypes,
  type NotAddedReason,
  type PlanSummary,
} from './plan';
import {
  followupSelectionSchema,
  readFollowupCandidate,
  readLinkedRepairCandidate,
} from './repair-preview';
import { buildSourceUnion } from './source-union';
import {
  assertDistinctParts,
  assertNoMissingParts,
  splitExportDifferences,
  splitExports,
  type ExportPart,
  type SplitExport,
} from './split-export';
import {
  applyPlan,
  oversizedAttachments,
  skippedAttachments,
  progress,
  verifyPlan,
  verificationReport,
  withClient,
  type ApplyProgress,
} from './transfer';
import { openZipCache, type ZipCache } from './zip-cache';
import { clearZipCheck, withZipCheck } from './zip-check';
import { writeMigrationReport } from '../../.claude/skills/notion-to-tsuzunowa/migration-report.mjs';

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

const configSchema = z
  .strictObject({
    zip: z.string().refine(isAbsolute).optional(),
    zips: z.array(z.string().refine(isAbsolute)).min(1).optional(),
    // Which of zips to take a page or table from when their copies differ,
    // best first. Left out, differing copies are held and block apply.
    preferZips: z.array(z.string().refine(isAbsolute)).min(1).optional(),
    output: z.string().refine(isAbsolute),
    // Where the checks made on the ZIP, and the parts taken out of a wrapped
    // export, are kept. Name a private directory of its own, outside every
    // output directory: each plan gets a fresh output directory, and these
    // are far too large to write out again for each of them. Left out, they
    // stay in the run's own output directory, as they always did.
    zipCache: z.string().refine(isAbsolute).optional(),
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
    // How often apply and verify say where they are. 0 turns the reports off.
    progressSeconds: z.number().int().min(0).max(3600).default(30),
    // How many attachments are in the air at once. One is the old behaviour.
    uploadConcurrency: z.number().int().min(1).max(16).default(4),
    // How many batches of nodes or document updates are in the air at once.
    // One is the old behaviour. The server answers each batch from a Postgres
    // pool of ten connections, so past about eight this waits on that pool.
    mutationConcurrency: z.number().int().min(1).max(8).default(4),
    // How many pages, rows and databases verify reads at once.
    verifyConcurrency: z.number().int().min(1).max(16).default(4),
    maxEntries: z.number().int().positive().default(100_000),
    maxExpandedBytes: z
      .number()
      .int()
      .positive()
      .default(100 * 1024 ** 3),
    maxFileBytes: z.number().int().positive().optional(),
    // Leave attachments larger than this many bytes for later. Unlike
    // maxFileBytes, which plans them away as text, this keeps them in the
    // plan with their IDs: the page shows the name of a file whose contents
    // are missing, and raising or removing the limit on the same run sends
    // only those. It may therefore change between runs of one checkpoint.
    skipAttachmentsOver: z.number().int().positive().optional(),
    // Plan a split export although some of its numbered parts are absent.
    allowMissingParts: z.boolean().default(false),
    parents: z.string().refine(isAbsolute).optional(),
    rows: z.string().refine(isAbsolute).optional(),
    // A folder with one file for each database: the relations, formulas and
    // rollups read from Notion for an export that has no columns for them.
    // Several folders are read in order, for tables that were read again.
    values: z
      .union([
        z.string().refine(isAbsolute),
        z.array(z.string().refine(isAbsolute)).min(1),
      ])
      .optional(),
    // A title is weak evidence; the run says whether this archive needs it.
    pairRowsByTitle: z.boolean().default(false),
    // The clock to read a time of day on. Notion writes a time with no zone
    // after it, as the clock the workspace showed, so without this the
    // machine running the import decides, and a server kept on UTC moves
    // every such time by its offset. Name the workspace's own zone, as IANA
    // spells it.
    timeZone: z
      .string()
      .refine((zone) => {
        try {
          new Intl.DateTimeFormat('en-US', { timeZone: zone });
          return true;
        } catch {
          return false;
        }
      }, 'Not a time zone this machine knows.')
      .optional(),
    sync: deltaSchema.optional(),
    // One database, or a list of them run one after another. The list is
    // resumable: a run stopped partway skips what it finished.
    enrichment: z.union([enrichmentSchema, enrichmentListSchema]).optional(),
    repairPreview: z
      .union([
        followupSelectionSchema,
        z.strictObject({
          proposedOutput: z.string().refine(isAbsolute),
          tablePath: z.string().min(1).optional(),
        }),
      ])
      .optional(),
  })
  .refine(
    (value) => (value.zip !== undefined) !== (value.zips !== undefined),
    'Specify exactly one of zip or zips.'
  )
  .refine(
    ({ zips, preferZips }) =>
      !preferZips || preferZips.every((path) => zips?.includes(path)),
    'preferZips may only name files listed in zips.'
  );

function write(value: unknown) {
  console.log(JSON.stringify(value, null, 2));
}

async function main() {
  // Which stage of a plan the hour goes to decides what is worth making
  // faster. Counts and milliseconds only: no paths, no page text.
  const runStarted = performance.now();
  const since = (from: number) => Math.round(performance.now() - from);
  const timing = archiveTiming();
  const [action, path, ...flags] = process.argv.slice(2);
  const limitFlag = flags.find((flag) => flag.startsWith('--max-operations='));
  const limit = limitFlag?.match(/^--max-operations=([1-9]\d*)$/)?.[1];
  const deferFlag = '--defer-upload-verification';
  // Verification compares the destination with the plan, body and all. Once
  // people work in the imported pages the editor rewrites those bodies and
  // they type rows the import never made, so a workspace in use can never be
  // verified again -- and enrichment, which asks for a verification first, is
  // shut out with it. This keeps every other check, insists nothing the
  // import made has gone, and reports what has moved on or been added.
  const inUseFlag = '--destination-in-use';
  const editedBodiesFlag = '--allow-edited-bodies';
  // Apply reads each attachment back as it sends it. Doing so once more takes
  // as long as downloading all of them, so it is asked for.
  const checkAttachmentsFlag = '--check-attachments';
  const fromStartFlag = '--from-start';
  // Reading the archive is the long part of a plan, and a plan is what
  // says which pages and rows Notion still has to answer for. Asking
  // while the archive is still open spares a second reading of it.
  const harvestFlag = '--harvest';
  // Hashing the source and reading every cached part back ask the same
  // question of the same untouched bytes on every replanning run, and
  // together they are most of a plan's hour. Reusing their answers trusts
  // what the file system reports about the files, so it is asked for, and
  // the plan it produces is a preview that nothing may be written from.
  // By default only the part checks are reused, so every plan still hashes
  // the source and proves the export itself has not changed; =all gives up
  // that proof as well.
  const reuseFlag = flags.find((flag) => flag.startsWith('--reuse-zip-checks'));
  const reuseScope =
    reuseFlag === '--reuse-zip-checks' ||
    reuseFlag === '--reuse-zip-checks=parts'
      ? 'parts'
      : reuseFlag === '--reuse-zip-checks=all'
        ? 'all'
        : undefined;
  const reuseZipChecks = !!reuseScope;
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
        action === 'verify' &&
        new Set(flags).size === flags.length &&
        !(flags.includes(inUseFlag) && flags.includes(editedBodiesFlag)) &&
        flags.every((flag) =>
          [
            inUseFlag,
            editedBodiesFlag,
            checkAttachmentsFlag,
            fromStartFlag,
          ].includes(flag)
        )
      ) &&
      !(
        action === 'plan' &&
        new Set(flags).size === flags.length &&
        flags.every(
          (flag) => flag === harvestFlag || (flag === reuseFlag && reuseScope)
        )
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
      'Usage: npm run notion:bulk -w scripts -- plan|apply|status|verify|sync|harvest|enrich|repair-preview|repair-prepare|repair-apply /absolute/path/to/run.json [--harvest] [--reuse-zip-checks[=parts|all]] [--max-operations=N] [--defer-upload-verification] [--overlap-zip-hash|--confirm-zip-recovery] [--allow-edited-bodies|--destination-in-use] [--check-attachments] [--from-start] [--dry-run] [--approve=SHA256]'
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
    skipAttachmentsOver,
  } = config;
  const multiple = config.zips !== undefined;
  const inputs = multiple ? [...new Set(config.zips!)].sort() : [zip!];
  if (overlap) {
    assert(
      !multiple,
      '--overlap-zip-hash supports a single ZIP; use ordinary apply for a ZIP set.'
    );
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
    format: multiple ? 2 : 1,
    ...(multiple ? { zips: inputs } : { zip: zip! }),
    title,
    target,
    limits,
    maxFileBytes: maxFileBytes ?? null,
    ...(config.preferZips && { preferZips: config.preferZips }),
  };
  const options: {
    selection: typeof selection;
    sha256: string;
    archives?: ArchiveSource[];
    // Set on plans that read the ZIPs of one split export as one source.
    // Earlier plans recorded separate paths for them, and resume with those.
    joinsSplitExports?: true;
    // Set on plans that leave the ZIP files inside a numbered part packed.
    // Earlier plans unpacked a part that held nothing else.
    keepsZipAttachments?: true;
  } = {
    selection,
    sha256: '',
    ...(multiple && { joinsSplitExports: true as const }),
    keepsZipAttachments: true,
  };
  let separateSources = false;
  let unpackParts = false;
  let archiveSources: FingerprintedZip[] | undefined;
  let archiveSource: FingerprintedZip | undefined;
  let pendingSource: Omit<PendingZip, 'expectedSha256'> | undefined;
  let cache: ZipCache | undefined;
  const fingerprintInputs = async (reportTiming = false) => {
    const sources: FingerprintedZip[] = [];
    for (const input of inputs) {
      const physical = await realpath(input);
      const before = await stat(physical);
      assert(before.isFile(), 'ZIP must be a regular file.');
      const measured = archiveTiming();
      sources.push(
        await fingerprintZip(
          physical,
          before,
          cache,
          reportTiming ? measured : undefined
        )
      );
      if (reportTiming) {
        timing.hash.ms += measured.hash.ms;
        timing.hash.bytes += measured.hash.bytes;
        timing.hash.taken ||= measured.hash.taken;
        timing.hash.reused ||= measured.hash.reused;
      }
    }
    if (multiple) {
      archiveSources = sources;
      options.archives = sources.map((source) => ({
        path: source.path,
        sha256: source.sha256,
        size: source.identity.size,
      }));
      options.sha256 = archiveSetHash(options.archives);
    } else {
      archiveSource = sources[0]!;
      options.sha256 = archiveSource.sha256;
    }
  };
  const openArchive = async <T>(
    source: FingerprintedZip | PendingZip | undefined,
    run: (
      archive: ReadonlyMap<string, ArchiveFile>,
      layout: ArchiveSetLayout
    ) => Promise<T>,
    timed = false
  ) => {
    if (archiveSources) {
      const started = performance.now();
      return withArchiveSet(
        archiveSources,
        output,
        limits,
        async (archive, layout) => {
          if (timed)
            timing.open = {
              ms: performance.now() - started,
              entries: archive.size,
            };
          return run(archive, layout);
        },
        cache,
        separateSources,
        unpackParts
      );
    }
    assert(source, 'Missing ZIP fingerprint.');
    return withArchive(
      source,
      output,
      limits,
      (archive, { parts, repeated }) => {
        const found = [{ path: source.path, parts }];
        // Apply reads what a plan has already accepted.
        if (action === 'plan') assertDistinctParts(found);
        return run(archive, {
          splitExports: splitExports(found, limits.maxEntries, repeated),
          whole: true,
        });
      },
      cache,
      timed ? timing : undefined,
      unpackParts
    );
  };
  if (repairAction) await fingerprintInputs();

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
        if (found.candidate.kind === 'inline-views') {
          assert.equal(
            readback.details.alreadyMarked,
            found.candidate.views.length,
            'Not every selected view carries the mark.'
          );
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
    let pendingHarvestPlan = meta<boolean>(db, 'pendingHarvestPlan') === true;
    const previewPlan = !!unverifiedZipChecks(db);
    const wantsHarvest = flags.includes(harvestFlag);
    if (
      pendingHarvestPlan &&
      action !== 'status' &&
      !(action === 'plan' && wantsHarvest)
    )
      requireCompletedPlan(db);
    if (previewPlan && action !== 'plan' && action !== 'status')
      requireCompletedPlan(db);
    const originalSummary = meta<PlanSummary>(db, 'summary');
    let summary = originalSummary && {
      ...originalSummary,
      largeDocuments: originalSummary.largeDocuments ?? [],
      oversizedFiles: originalSummary.oversizedFiles ?? [],
      deepestNesting: originalSummary.deepestNesting ?? null,
      nestingFailures: originalSummary.nestingFailures ?? [],
      rowBodyDifferences: originalSummary.rowBodyDifferences ?? [],
      fieldFallbacks: originalSummary.fieldFallbacks ?? [],
      notionBoundRows: originalSummary.notionBoundRows ?? 0,
      restoredViews: originalSummary.restoredViews ?? 0,
      ambiguousFolderParents: originalSummary.ambiguousFolderParents ?? [],
      unresolvedParents: originalSummary.unresolvedParents ?? [],
      blockedDocuments: originalSummary.blockedDocuments ?? 0,
    };
    // Cache receipts and the plan which consumes them are protected by
    // the same checkpoint lock. An existing verified plan stays verified.
    const useReuse =
      action === 'plan' &&
      reuseZipChecks &&
      (previewPlan || (!summary && !pendingHarvestPlan));
    const replacePreview = action === 'plan' && previewPlan && !reuseZipChecks;
    if (action === 'plan' && (!summary || replacePreview)) {
      // Say so before hours go into hashing and unpacking. Whatever cannot
      // be told from the outside is checked again once the ZIPs are open.
      const listed: { path: string; parts: ExportPart[] }[] = [];
      const budget = { remaining: maxEntries };
      for (const path of inputs) {
        const parts = await listedParts(path, budget);
        if (parts) listed.push({ path, parts });
      }
      if (!config.allowMissingParts && listed.length === inputs.length)
        assertNoMissingParts(splitExports(listed, maxEntries));
    }
    if (action === 'plan' || action === 'apply') {
      if (action === 'apply') await withClient(target, true, async () => {});
      cache = await openZipCache(config.zipCache ?? output, {
        sourceHash: useReuse && reuseScope === 'all',
        parts: useReuse,
      });
      if (overlap) {
        const physical = await realpath(zip!);
        const before = await stat(physical);
        assert(before.isFile(), 'ZIP must be a regular file.');
        pendingSource = { path: physical, identity: before };
      } else await fingerprintInputs(action === 'plan');
    }
    const saved = meta<typeof options>(db, 'binding');
    if (summary || pendingHarvestPlan || previewPlan || action !== 'plan') {
      assert(
        saved && (summary || pendingHarvestPlan || previewPlan),
        'Run plan first.'
      );
      assert.deepEqual(
        { ...saved.selection, target: null },
        { ...selection, target: null },
        'ZIP selection changed. Use the original configuration.'
      );
      // A plan describes the export, not where it goes, so a portable one may
      // be sent anywhere - until a run names a destination. From the first
      // write on, the rest of that run belongs to the same place; a second
      // destination gets its own output directory and its own copy of the
      // plan.
      const pinned =
        meta<typeof target>(db, 'destination') ??
        (!pendingHarvestPlan && portablePlan(db) && !hasMigrationWrites(db)
          ? undefined
          : saved.selection.target);
      if (pinned)
        assert.deepEqual(
          target,
          pinned,
          'Destination changed. Finish this run where it started, or use a copy of the plan made before its first apply.'
        );
      if (options.sha256 && !replacePreview)
        assert.equal(
          options.sha256,
          saved.sha256,
          'The ZIP changed since planning.'
        );
      if (options.archives && !replacePreview)
        assert.deepEqual(
          options.archives,
          saved!.archives,
          'A source ZIP changed since planning. Review each input fingerprint.'
        );
    }
    // A plan being built anew is not held to how an earlier one read the ZIPs.
    const resumes =
      !!saved && (action !== 'plan' || pendingHarvestPlan) && !replacePreview;
    separateSources = resumes && multiple && !saved.joinsSplitExports;
    unpackParts = resumes && !saved.keepsZipAttachments;
    if (action === 'status' && previewPlan)
      return write({
        phase: 'preview',
        requiresStrictPlan: true,
        reusedChecks: unverifiedZipChecks(db),
        ...(pendingHarvestPlan && { pendingHarvestPlan: true }),
        pendingZipCheck,
        ...(summary && { rootId: summary.rootId }),
        ...progress(db, skipAttachmentsOver),
        complete: false,
        verification: null,
      });
    if (summary && !pendingHarvestPlan)
      assert(
        db.prepare('SELECT 1 FROM nodes WHERE id=?').get(summary.rootId),
        'Incomplete plan checkpoint. Review the run and use a new output directory.'
      );
    if (action === 'status' && pendingHarvestPlan)
      return write({
        phase: 'planning',
        pendingHarvestPlan: true,
        pendingZipCheck,
        ...progress(db, skipAttachmentsOver),
        complete: false,
        verification: null,
      });

    // The attachments left out by skipAttachmentsOver, by name. Rewritten
    // when a later run has sent them, so it never lists what is there.
    const skippedListing = join(output, 'skipped-attachments.json');
    const listSkipped = async () => {
      const files = skippedAttachments(db, skipAttachmentsOver);
      const bytes = files.reduce((sum, file) => sum + file.size, 0);
      if (skipAttachmentsOver !== undefined || existsSync(skippedListing))
        await writeFile(
          skippedListing,
          JSON.stringify(
            {
              skipAttachmentsOver: skipAttachmentsOver ?? null,
              count: files.length,
              bytes,
              files,
            },
            null,
            2
          ) + '\n',
          { mode: 0o600 }
        );
      return { count: files.length, bytes };
    };
    const splitReport = () => {
      const found = meta<SplitExport[]>(db, 'split-exports');
      const legacySeparated = !!meta(db, 'legacy-separated-export');
      // Old single ZIP checkpoints can also hold only the first bundle of a
      // numbered export. Destination readback does not inspect that inventory.
      const legacyUnchecked = !meta(db, 'export-layout-checked');
      return {
        ...(found && { splitExports: found }),
        ...((found?.length || legacySeparated || legacyUnchecked) && {
          sourceComplete: false as const,
        }),
        ...(legacySeparated && { legacySeparated: true }),
        ...(legacyUnchecked && { legacyLayoutUnchecked: true }),
      };
    };
    const report = async (
      plan: PlanSummary,
      phase: 'plan' | 'apply' | 'verify',
      sha256: string,
      verification?: Awaited<ReturnType<typeof verifyPlan>>
    ) => {
      const skippedChecks = unverifiedZipChecks(db);
      const skipped = await listSkipped();
      const source = splitReport();
      const withoutRow = (reason: NotAddedReason) =>
        plan.looseRowPages?.filter(({ notAdded }) => notAdded === reason)
          .length ?? 0;
      const destinationVerification =
        verification && verificationReport(verification);
      return writeMigrationReport(output, {
        // Archive checks and completeness of an export are separate claims.
        integrity: {
          verified: !skippedChecks && source.sourceComplete !== false,
          ...(source.sourceComplete === false && {
            archiveChecksVerified: !skippedChecks,
            sourceComplete: false,
          }),
          ...(skippedChecks && { skipped: skippedChecks }),
        },
        phase,
        status:
          phase === 'verify'
            ? source.sourceComplete === false
              ? 'incomplete'
              : (destinationVerification?.status ?? 'verified')
            : plan.blockedDocuments ||
                plan.sourceConflicts?.length ||
                skippedChecks
              ? 'blocked'
              : source.sourceComplete === false
                ? 'incomplete'
                : phase === 'apply'
                  ? progress(db, skipAttachmentsOver).complete
                    ? 'applied'
                    : 'paused'
                  : 'planned',
        mode: 'zip',
        ...(destinationVerification && {
          bodyVerification: destinationVerification.bodyVerification,
          hierarchyVerification: destinationVerification.hierarchyVerification,
          titleVerification: destinationVerification.titleVerification,
          attachmentVerification: {
            present: verification.attachments,
            contentsReadBack: verification.attachmentsReadBack,
          },
          ...(verification.checkedSince && {
            checkedSince: verification.checkedSince,
          }),
        }),
        runner: 'bulk',
        source: {
          sha256,
          ...((options.archives ?? saved?.archives) && {
            archives: options.archives ?? saved?.archives,
          }),
          ...source,
        },
        destination: {
          workspaceId: target.workspaceId,
          parentId: target.parentId,
          ...(phase !== 'plan' && { rootId: plan.rootId }),
        },
        counts: {
          pages: plan.pages,
          databases: plan.databases,
          records: plan.records,
          attachments: plan.attachments,
          ...(skipAttachmentsOver !== undefined && {
            attachmentsSkipped: skipped.count,
            attachmentsSkippedBytes: skipped.bytes,
          }),
        },
        databaseColumnTypes: meta<DatabaseColumnTypes[]>(
          db,
          'database-column-types'
        ),
        rowBodyAssignments: {
          notionApi: plan.notionBoundRows ?? 0,
          title: plan.titlePairedRows ?? 0,
          values: plan.valuePairedRows ?? 0,
          addedFromPages: plan.rowsAddedFromPages ?? 0,
        },
        // Always given, because nothing else shows a row that went wrong:
        // verify compares the server with this plan.
        rowPages: {
          keptAsPages: plan.looseRowPages?.length ?? null,
          reasons: Object.fromEntries(
            [...new Set(plan.looseRowPages?.map(({ reason }) => reason))].map(
              (reason) => [
                reason,
                plan.looseRowPages!.filter((page) => page.reason === reason)
                  .length,
              ]
            )
          ),
          rowsWithoutPage: plan.rowsWithoutPage ?? null,
          // Rows that may be there twice, with the column that marks them.
          addedAsRows: {
            count: plan.addedRowPages?.length ?? 0,
            databases: [
              ...new Set(
                plan.addedRowPages?.map(({ databasePath }) => databasePath)
              ),
            ].map((path) => {
              const added = plan.addedRowPages!.filter(
                ({ databasePath }) => databasePath === path
              );
              return {
                path,
                count: added.length,
                markedBy: added[0]!.markedBy,
              };
            }),
          },
          notAddedAsRows: {
            empty: withoutRow('empty'),
            fitsNoRow: withoutRow('fits-no-row'),
          },
        },
        ...(plan.templates && { templates: plan.templates }),
        differences: [
          ...splitExportDifferences(source.splitExports ?? []),
          ...(source.legacySeparated
            ? [
                {
                  code: 'export-legacy-separated',
                  message:
                    'This checkpoint keeps bundles in separate namespaces. Resume preserves prior destination IDs; cross-bundle links, hierarchy and files are not fully reconstructed. Use a new plan for the joined export.',
                },
              ]
            : []),
          ...(source.legacyLayoutUnchecked
            ? [
                {
                  code: 'export-legacy-layout-unchecked',
                  message:
                    'This older ZIP checkpoint has no checked export-part inventory. Destination readback does not prove source completeness. Apply again with the original ZIPs to check their fingerprints and inventory; completed runs send no new mutations.',
                },
              ]
            : []),
          ...planDifferences(plan),
          ...(destinationVerification?.differences ?? []),
          ...(skipped.count
            ? [
                {
                  code: 'attachments-skipped',
                  count: skipped.count,
                  bytes: skipped.bytes,
                  message:
                    'Attachments above skipAttachmentsOver were left out on purpose. Their pages name them. They are listed in skipped-attachments.json; raise or remove the limit and apply again to add them.',
                },
              ]
            : []),
          ...(skippedChecks
            ? [
                {
                  code: 'zip-plan-preview',
                  message:
                    'Run plan without --reuse-zip-checks before applying this preview.',
                },
              ]
            : []),
        ],
      });
    };

    if (action === 'plan') {
      if (replacePreview) {
        // A strict replan must read the real archive again and replace
        // every preview-derived node. Keep the hold until it completes.
        clearPlan(db);
        db.exec("DELETE FROM meta WHERE name='pendingHarvestPlan'");
        pendingHarvestPlan = false;
        summary = undefined;
      }
      if (summary && !pendingHarvestPlan) {
        // Nothing was planned here: the archive is never opened, so a
        // second run on one output says nothing about how long planning
        // takes.
        const reported = performance.now();
        await report(summary, 'plan', options.sha256);
        return write({
          phase: previewPlan ? 'preview' : 'planned',
          ...(previewPlan && {
            requiresStrictPlan: true,
            reusedChecks: unverifiedZipChecks(db),
          }),
          zipSha256: options.sha256,
          ...(multiple && {
            sourceSetSha256: options.sha256,
            archives: options.archives,
          }),
          ...splitReport(),
          stages: {
            outcome: 'existing-plan-returned' as const,
            ...timing,
            report: { ms: since(reported) },
            total: { ms: since(runStarted) },
          },
          ...summary,
        });
      }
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
      const values = config.values
        ? await readNotionValues([config.values].flat())
        : undefined;
      assert(archiveSource || archiveSources, 'Missing ZIP fingerprint.');
      let firstPlanMs = 0;
      let harvestMs = 0;
      let secondPlanMs = 0;
      const token = wantsHarvest ? process.env.NOTION_TOKEN : undefined;
      assert(
        !wantsHarvest || token,
        'Set NOTION_TOKEN to a Notion integration that can read the exported pages, or plan without --harvest.'
      );
      let split: SplitExport[] = [];
      const result = await openArchive(
        archiveSource,
        async (archive, layout) => {
          split = layout.splitExports;
          if (!config.allowMissingParts) assertNoMissingParts(split);
          assert(
            !separateSources ||
              split.every(({ sources }) => sources.length === 1),
            'This unfinished plan was started by an earlier version that reads the bundles of one export separately. Plan again in a new empty output directory.'
          );
          // Invalid envelopes must not pin their hashes or leave harvest/
          // preview holds. Once the archive is accepted, persist both before
          // building the first plan so interruption remains resumable.
          commit(db, () => {
            if (!pendingHarvestPlan) {
              putMeta(db, 'binding', options);
              if (wantsHarvest) putMeta(db, 'pendingHarvestPlan', true);
            }
            if (useReuse) {
              putMeta(db, 'unverifiedZipPlan', true);
              putMeta(db, 'unverifiedChecks', {
                format: 1,
                sourceHash: null,
                parts: null,
              } satisfies SkippedZipChecks);
            }
          });
          const plan = async (
            parents: typeof notionParents,
            rows: typeof notionRows
          ) => {
            const union = !layout.whole
              ? await buildSourceUnion(
                  archive,
                  parents,
                  config.preferZips?.map(
                    (path) => archiveSources![inputs.indexOf(path)]!.sha256
                  )
                )
              : undefined;
            return buildPlan(
              db,
              archive,
              title,
              maxFileBytes,
              parents,
              config.pairRowsByTitle,
              rows,
              union,
              config.timeZone,
              values
            );
          };
          const firstStarted = performance.now();
          const first = summary ?? (await plan(notionParents, notionRows));
          if (!summary) firstPlanMs = since(firstStarted);
          if (!token) return first;
          const askedStarted = performance.now();
          // The first pass is what tells Notion which pages and rows to
          // answer for, and its answers change where things are placed,
          // so the plan is built again on top of them. The archive is
          // still open, which is the whole point of doing it here.
          const asked = await harvestForPlan({
            db,
            summary: first,
            output,
            token,
            parents: harvested,
            rows: notionRows,
          });
          harvestMs = since(askedStarted);
          clearPlan(db);
          const againStarted = performance.now();
          const again = await plan(
            new Map(Object.entries(asked.parents.parents)),
            asked.rows
          );
          secondPlanMs = since(againStarted);
          return again;
        },
        true
      );
      // Do not expose the first pass (or a cleared/failed replacement) as an
      // applicable plan. Only release the hold after the final plan is saved.
      const skipped = cache?.skipped ?? { sourceHash: 0, parts: 0 };
      commit(db, () => {
        putMeta(db, 'export-layout-checked', true);
        if (split.length) putMeta(db, 'split-exports', split);
        else db.exec("DELETE FROM meta WHERE name='split-exports'");
        if (wantsHarvest)
          db.exec("DELETE FROM meta WHERE name='pendingHarvestPlan'");
        if (useReuse)
          putMeta(db, 'unverifiedChecks', {
            format: 1,
            ...skipped,
          } satisfies SkippedZipChecks);
        // Clear both versions of the preview hold in the same transaction
        // only after strict planning completes.
        else
          db.exec(
            "DELETE FROM meta WHERE name IN ('unverifiedZipPlan','unverifiedChecks')"
          );
      });
      const reported = performance.now();
      await report(result, 'plan', options.sha256);
      return write({
        phase: useReuse ? 'preview' : 'planned',
        ...(useReuse && {
          requiresStrictPlan: true,
          reusedChecks: { format: 1, ...skipped },
        }),
        zipSha256: options.sha256,
        ...(multiple && {
          sourceSetSha256: options.sha256,
          archives: options.archives,
        }),
        ...splitReport(),
        stages: {
          outcome: replacePreview
            ? 'strict-preview-replaced'
            : summary
              ? 'resumed-plan'
              : 'new-plan',
          ...timing,
          firstPlan: { ms: firstPlanMs },
          harvest: { ms: harvestMs },
          secondPlan: { ms: secondPlanMs },
          report: { ms: since(reported) },
          total: { ms: since(runStarted) },
        },
        ...result,
      });
    }

    if (action === 'status')
      return write({
        ...splitReport(),
        pendingZipCheck,
        rootId: summary!.rootId,
        ...progress(db, skipAttachmentsOver),
        ...(pendingZipCheck && { complete: false }),
        blockedDocuments: summary!.blockedDocuments,
        ...(summary!.sourceConflicts && {
          sourceConflicts: summary!.sourceConflicts,
        }),
        verification: meta(db, 'verification') ?? null,
      });

    if (action === 'harvest') {
      const token = process.env.NOTION_TOKEN;
      assert(
        token,
        'Set NOTION_TOKEN to a Notion integration that can read the exported pages.'
      );
      const harvest = await harvestForPlan({
        db,
        summary: summary!,
        output,
        token,
      });
      return write({ phase: 'harvested', ...harvest.counts });
    }

    requireConsistentSources(db);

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
      if ('databases' in enrichment) {
        const total = enrichment.databases.length;
        return write(
          await withClient(target, !dryRun, (client) =>
            enrichDatabases(
              db,
              client,
              target,
              enrichment.databases,
              output,
              dryRun,
              undefined,
              (done) =>
                console.error('enrich ' + done + '/' + total + ' databases')
            )
          )
        );
      }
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
      if (action === 'verify') {
        const verified = await withClient(target, false, (client) =>
          verifyPlan(
            db,
            client,
            target,
            summary!.rootId,
            flags.includes(editedBodiesFlag) || flags.includes(inUseFlag),
            flags.includes(inUseFlag),
            skipAttachmentsOver,
            {
              concurrency: config.verifyConcurrency,
              downloads: config.uploadConcurrency,
              checkAttachments: flags.includes(checkAttachmentsFlag),
              resume: !flags.includes(fromStartFlag),
              stop: () => interrupted,
              onProgress: config.progressSeconds ? announce : undefined,
              progressIntervalMs: config.progressSeconds * 1000,
            }
          )
        );
        await report(summary!, 'verify', saved!.sha256, verified);
        return write({
          phase:
            splitReport().sourceComplete === false ? 'incomplete' : 'verified',
          rootId: summary!.rootId,
          ...verified,
          ...splitReport(),
        });
      }
      let rateLimit = { waits: 0, waitMs: 0 };
      const removed: { id: string; path: string }[] = [];
      const operations = await withClient(target, true, async (client) => {
        const refused = oversizedAttachments(
          db,
          client.maxFileSize,
          skipAttachmentsOver
        );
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
          // Apply never takes a recorded hash: the cache only keeps what
          // this run checks, so the parts hold their place in it.
          archiveSource = await fingerprintZip(
            pendingSource.path,
            pendingSource.identity,
            cache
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
        assert(source || archiveSources, 'Missing ZIP fingerprint.');
        const done = await openArchive(source, async (archive, layout) => {
          const legacySeparated =
            separateSources &&
            layout.splitExports.some(({ sources }) => sources.length > 1);
          commit(db, () => {
            putMeta(db, 'export-layout-checked', true);
            putMeta(db, 'split-exports', layout.splitExports);
            if (legacySeparated) putMeta(db, 'legacy-separated-export', true);
          });
          if (
            !config.allowMissingParts &&
            layout.splitExports.some(({ missing }) => missing.length)
          ) {
            // A prior intentional subset is not implicitly approved by a
            // subsequent apply using a stricter configuration.
            await report(summary!, 'apply', saved!.sha256);
            assertNoMissingParts(layout.splitExports);
          }
          if (legacySeparated) {
            await report(summary!, 'apply', saved!.sha256);
            assert(
              meta(db, 'destination') || hasMigrationWrites(db),
              'This unapplied checkpoint reads bundles of one export separately. Plan again in a new empty output directory before applying.'
            );
            console.error(
              'This plan reads the bundles of one export separately, so links and files between them are missing. A new plan in an empty output directory joins them.'
            );
          }
          bindDestination(db, target);
          await listSkipped();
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
              wait,
              skipAttachmentsOver,
              (file) => {
                removed.push(file);
                console.error(
                  'Not found at the destination, so its contents were not sent: ' +
                    file.path
                );
              }
            );
          if (source && 'expectedSha256' in source) {
            console.error(
              'Checking ZIP SHA-256 during node creation. A failed check requires manual review.'
            );
            return withZipCheck(db, source, run);
          }
          // The normal fingerprint comparison and all part checks passed.
          if (recover) clearZipCheck(db);
          return run();
        });
        rateLimit = {
          waits: client.rateLimitWaits,
          waitMs: client.rateLimitWaitMs,
        };
        return done;
      });
      const state = progress(db, skipAttachmentsOver);
      await report(summary!, 'apply', saved!.sha256);
      write({
        phase: state.complete ? 'applied' : 'paused',
        rootId: summary!.rootId,
        operations,
        ...splitReport(),
        ...state,
        ...(removed.length && { attachmentsNotFound: removed }),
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
