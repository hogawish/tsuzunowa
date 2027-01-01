import { randomUUID } from 'node:crypto';
import {
  mkdir,
  readFile,
  realpath,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';

import { z } from 'zod/v4';

import { fingerprintZip, withArchive, type ArchiveFile } from './archive';
import { withArchiveSet } from './archive-set';
import { claimLock, meta } from './checkpoint';
import { withPlan, type Plan } from './page-check';
import { onePage } from './page-check-repairs';
import {
  approvalOf,
  changesAnything,
  emptyMemory,
  PageRedo,
  type RedoMemory,
} from './page-redo';
import { applyRedo, contentsBefore, type RedoWriter } from './page-redo-apply';
import { choiceReport, redoReport, resultReport } from './page-redo-report';
import { withClient, type Target } from './transfer';
import { openZipCache } from './zip-cache';

const absolute = z.string().refine(isAbsolute, 'Use an absolute path.');
/** The same file as for the check. */
const configSchema = z.strictObject({
  run: absolute,
  proposed: absolute.optional(),
  output: absolute,
  webUrl: z
    .url({ protocol: /^https?$/ })
    .transform((value) => new URL(value).origin)
    .optional(),
  language: z.enum(['en', 'ja']).default('en'),
});
const runSchema = z.looseObject({
  output: absolute,
  zipCache: absolute.optional(),
  target: z.looseObject({
    apiUrl: z.url().transform((value) => new URL(value).origin),
    workspaceId: z.string(),
    userId: z.string(),
    parentId: z.string(),
  }),
});

async function replace(path: string, value: unknown) {
  const temporary = path + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', {
    mode: 0o600,
    flag: 'wx',
  });
  await rename(temporary, path);
}

/**
 * The export a plan was made from. Its checksum was taken when it was planned,
 * and is taken again only when the file has changed since: a page would
 * otherwise wait for a hash over the whole export.
 */
async function withExport<T>(
  plan: Plan,
  output: string,
  zipCache: string | undefined,
  run: (archive: ReadonlyMap<string, ArchiveFile>) => Promise<T>
) {
  const binding = meta<{
    sha256: string;
    archives?: { path: string; sha256: string }[];
    selection: {
      zip?: string;
      zips?: string[];
      limits: { maxEntries: number; maxExpandedBytes: number };
    };
  }>(plan.db, 'binding');
  if (!binding) throw new Error('The plan does not say which export it reads.');
  const { selection } = binding;
  const cache = await openZipCache(zipCache ?? output, {
    sourceHash: true,
    parts: true,
  });
  const sources = [];
  for (const path of selection.zips ?? [selection.zip!])
    sources.push(await fingerprintZip(await realpath(path), undefined, cache));
  const known = binding.archives?.map(({ sha256 }) => sha256) ?? [
    binding.sha256,
  ];
  if (sources.some(({ sha256 }) => !known.includes(sha256)))
    throw new Error('The export is not the one this plan was made from.');
  return selection.zips
    ? withArchiveSet(sources, output, selection.limits, run, cache)
    : withArchive(sources[0]!, output, selection.limits, run, cache);
}

async function main() {
  const [path, address, ...flags] = process.argv.slice(2);
  const values = (name: string) =>
    flags
      .filter((flag) => flag.startsWith(`--${name}=`))
      .map((flag) => flag.slice(name.length + 3));
  const [other, ...others] = values('with');
  const [approval, ...approvals] = values('approve');
  const overwrite = values('overwrite');
  if (
    !path ||
    !address ||
    others.length ||
    approvals.length ||
    (approval !== undefined && !/^[a-f0-9]{64}$/.test(approval)) ||
    [other, ...overwrite].includes('') ||
    flags.some((flag) => !/^--(?:with|approve|overwrite)=/.test(flag))
  )
    throw new Error(
      'Usage: npm run notion:redo-page -w scripts -- /absolute/path/to/check.json PAGE_URL [--with=PAGE_URL] [--overwrite=PAGE_URL ...] [--approve=SHA256]'
    );
  const config = configSchema.parse(JSON.parse(await readFile(path, 'utf8')));
  const run = runSchema.parse(JSON.parse(await readFile(config.run, 'utf8')));
  const applied = await realpath(run.output);
  const newer = config.proposed ? await realpath(config.proposed) : applied;
  for (const directory of [applied, newer])
    if (!relative(directory, config.output))
      throw new Error('Use a separate directory for the result.');
  const base = config.webUrl ?? run.target.apiUrl;
  const link = (id: string) => base + '/' + run.target.workspaceId + '/' + id;
  const { language } = config;

  await mkdir(config.output, { recursive: true, mode: 0o700 });
  const lockPath = join(config.output, 'redo.lock');
  const lock = await claimLock(lockPath, {
    subject: 'Redoing a page',
    taken: 'Another page is being redone. Try again.',
  });
  try {
    await lock.writeFile(String(process.pid));
    await withPlan(applied, async (old) => {
      const { apiUrl, workspaceId, userId, parentId } = run.target;
      const target: Target = { apiUrl, workspaceId, userId, parentId };
      const planned = old.target;
      if (
        !planned ||
        Object.entries(target).some(
          ([key, value]) => planned[key as keyof Target] !== value
        )
      )
        throw new Error(
          'The target of the run file is not where this import was applied.'
        );
      const redo = (source: Plan) =>
        withClient(target, false, async (client) => {
          const writer: RedoWriter = {
            node: (id) => client.nodeState(id),
            body: (id) => client.body(id),
            snapshot: (id, offset) => client.snapshot(id, offset),
            awaitsContents: (id) => client.awaitsContents(id),
            mutate: (mutations) => client.mutate(mutations),
            upload: (...args) => client.upload(...args),
            repairFollowup: (...args) => client.repairFollowup(...args),
          };
          const memoryPath = join(config.output, 'redone.json');
          const memory = await readFile(memoryPath, 'utf8').then(
            (text) => JSON.parse(text) as RedoMemory,
            (error: NodeJS.ErrnoException) => {
              if (error.code !== 'ENOENT') throw error;
              return emptyMemory();
            }
          );
          const row = onePage(old, address, link);
          const partner =
            other === undefined ? undefined : onePage(old, other, link);
          const replaced = new Set(
            overwrite.map((value) => {
              const id = /([a-z0-9]{28})\/?(?:[?#].*)?$/.exec(value)?.[1];
              if (!id)
                throw new Error('--overwrite takes an address in Tsuzunowa.');
              return id;
            })
          );
          const prepare = async () => {
            const redo = new PageRedo(old, source, writer, memory, replaced);
            const choice = redo.choose(row, partner);
            if (choice.status === 'choose') return choice;
            return { ...choice, plan: await redo.plan(choice) };
          };
          const found = await prepare();
          if (found.status === 'choose') {
            process.stdout.write(
              choiceReport(
                found.of,
                found.candidates.map((node) => old.side(node)),
                language,
                link
              )
            );
            return;
          }
          const { plan } = found;
          const expected = changesAnything(plan) ? approvalOf(plan) : undefined;
          if (approval === undefined || !expected) {
            process.stdout.write(
              redoReport(plan, {
                language,
                link,
                command: [
                  `npm run notion:redo-page -w scripts -- "${path}" "${link(row.id)}"`,
                  ...(partner ? [`--with="${link(partner.id)}"`] : []),
                  ...[...replaced].map((id) => `--overwrite="${link(id)}"`),
                ].join(' '),
                approval: expected,
              })
            );
            return;
          }
          if (approval !== expected)
            throw new Error(
              'The page has changed since that number was shown. Run the command without --approve and look again.'
            );
          const directory = join(config.output, plan.target.id);
          await mkdir(directory, { recursive: true, mode: 0o700 });
          const backup = join(
            directory,
            'before-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json'
          );
          await replace(backup, await contentsBefore(writer, plan));
          const result = await applyRedo(
            writer,
            plan,
            memory,
            () => replace(memoryPath, memory),
            (write) => withExport(source, newer, run.zipCache, write)
          );
          const after = await prepare();
          const left =
            after.status === 'ready'
              ? after.plan.creates.length +
                after.plan.moves.length +
                after.plan.uploads.length +
                after.plan.bodies.length +
                after.plan.values.length
              : 0;
          process.stdout.write(resultReport(result, left, backup, language));
          if (left) process.exitCode = 1;
        });
      await (newer === applied ? redo(old) : withPlan(newer, redo));
    });
  } finally {
    await lock.close();
    await unlink(lockPath);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
