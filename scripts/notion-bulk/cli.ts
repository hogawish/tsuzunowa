import assert from 'node:assert/strict';
import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

import { z } from 'zod/v4';

import { withArchive, zipHash } from './archive';
import { meta, putMeta, withCheckpoint } from './checkpoint';
import { buildPlan, type PlanSummary } from './plan';
import type { ApplyProgress } from './transfer';
import { applyPlan, progress, verifyPlan, withClient } from './transfer';

const id = z.string().regex(/^[a-z0-9]+$/);
const duration = (ms: number) => {
  const total = Math.round(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  return hours
    ? hours + 'h' + minutes + 'm'
    : minutes + 'm' + (total % 60) + 's';
};

const configSchema = z.strictObject({
  zip: z.string().refine(isAbsolute),
  output: z.string().refine(isAbsolute),
  title: z.string().trim().min(1).max(200).default('Notion import'),
  target: z.strictObject({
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
  }),
  batchSize: z.number().int().min(1).max(100).default(25),
  // How often apply says where it is. 0 turns the reports off.
  progressSeconds: z.number().int().min(0).max(3600).default(30),
  maxEntries: z.number().int().positive().default(100_000),
  maxExpandedBytes: z
    .number()
    .int()
    .positive()
    .default(100 * 1024 ** 3),
  maxFileBytes: z.number().int().positive().optional(),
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
  if (
    !path ||
    !['plan', 'apply', 'status', 'verify'].includes(action ?? '') ||
    (flags.length &&
      !(
        action === 'apply' &&
        new Set(flags).size === flags.length &&
        flags.every(
          (flag) =>
            flag === deferFlag ||
            (flag === limitFlag && limit && Number.isSafeInteger(Number(limit)))
        )
      ))
  ) {
    throw new Error(
      'Usage: npm run notion:bulk -w scripts -- plan|apply|status|verify /absolute/path/to/run.json [--max-operations=N] [--defer-upload-verification]'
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
  if (action === 'plan' || action === 'apply') {
    const source = await realpath(zip);
    const before = await stat(source);
    assert(before.isFile(), 'ZIP must be a regular file.');
    options.sha256 = await zipHash(source);
    const after = await stat(source);
    assert(
      before.size === after.size &&
        before.mtimeMs === after.mtimeMs &&
        before.ino === after.ino,
      'The ZIP changed while being read.'
    );
  }

  await withCheckpoint(output, async (db) => {
    const originalSummary = meta<PlanSummary>(db, 'summary');
    const summary = originalSummary && {
      ...originalSummary,
      largeDocuments: originalSummary.largeDocuments ?? [],
      oversizedFiles: originalSummary.oversizedFiles ?? [],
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

    if (action === 'plan') {
      if (summary)
        return write({
          phase: 'planned',
          zipSha256: options.sha256,
          ...summary,
        });
      putMeta(db, 'binding', options);
      const result = await withArchive(zip, output, limits, (archive) =>
        buildPlan(
          db,
          archive,
          target.workspaceId,
          target.parentId,
          title,
          maxFileBytes
        )
      );
      return write({ phase: 'planned', zipSha256: options.sha256, ...result });
    }

    if (action === 'status')
      return write({
        rootId: summary!.rootId,
        ...progress(db),
        blockedDocuments: summary!.blockedDocuments,
        verification: meta(db, 'verification') ?? null,
      });

    assert(
      !summary!.blockedDocuments,
      'Some documents cannot be written within the API limit. Review the largeDocuments report from plan before applying.'
    );

    if (action === 'verify') {
      const verified = await withClient(target, false, (client) =>
        verifyPlan(db, client, target, summary!.rootId)
      );
      putMeta(db, 'verification', verified);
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
        const done = await withArchive(zip, output, limits, (archive) =>
          applyPlan(
            db,
            client,
            archive,
            batchSize,
            () => interrupted,
            limit ? Number(limit) : undefined,
            deferUploadVerification,
            config.progressSeconds ? announce : undefined,
            config.progressSeconds * 1000
          )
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
