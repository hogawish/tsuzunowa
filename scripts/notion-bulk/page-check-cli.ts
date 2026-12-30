import { randomUUID } from 'node:crypto';
import {
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';

import { z } from 'zod/v4';

import { withPlan, type LiveReader } from './page-check';
import { checkPage, onePage, type PageCheck } from './page-check-repairs';
import { pageCheckReport } from './page-check-report';
import { withClient, type Target } from './transfer';

const absolute = z.string().refine(isAbsolute, 'Use an absolute path.');
const configSchema = z.strictObject({
  // The run file the import was applied with. It is only read.
  run: absolute,
  // The output directory of a newer plan of the export, to compare with.
  proposed: absolute.optional(),
  // Where the result and the run files of the repairs go. They hold titles
  // and text, so name a directory only the people who may see them can open.
  output: absolute,
  // Where people open Tsuzunowa, when it is not the address of its API.
  webUrl: z
    .url({ protocol: /^https?$/ })
    .transform((value) => new URL(value).origin)
    .optional(),
  language: z.enum(['en', 'ja']).default('en'),
});
const runSchema = z.looseObject({
  output: absolute,
  target: z.looseObject({
    apiUrl: z.url().transform((value) => new URL(value).origin),
    workspaceId: z.string(),
    userId: z.string(),
    parentId: z.string(),
  }),
});

async function replace(path: string, data: string) {
  const temporary = path + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, data, { mode: 0o600, flag: 'wx' });
  await rename(temporary, path);
}

async function main() {
  const [path, address, ...flags] = process.argv.slice(2);
  const other = flags.find((flag) => flag.startsWith('--with='))?.slice(7);
  const known = flags.filter(
    (flag) =>
      flag === '--offline' || flag === '--append' || flag.startsWith('--with=')
  );
  if (
    !path ||
    !address ||
    other === '' ||
    known.length !== flags.length ||
    new Set(flags.map((flag) => flag.split('=')[0])).size !== flags.length
  )
    throw new Error(
      'Usage: npm run notion:check-page -w scripts -- /absolute/path/to/check.json PAGE_URL [--with=PAGE_URL] [--append] [--offline]'
    );
  const config = configSchema.parse(JSON.parse(await readFile(path, 'utf8')));
  const saved: unknown = JSON.parse(await readFile(config.run, 'utf8'));
  const run = runSchema.parse(saved);
  const applied = await realpath(run.output);
  const newer = config.proposed && (await realpath(config.proposed));
  if (newer && !relative(applied, newer))
    throw new Error('proposed is the import itself. Give a separate plan.');
  for (const directory of [applied, newer])
    if (directory && !relative(directory, config.output))
      throw new Error('Use a separate directory for the result.');
  const base = config.webUrl ?? run.target.apiUrl;
  const link = (id: string) => base + '/' + run.target.workspaceId + '/' + id;

  await withPlan(applied, async (old) => {
    const target: Target = {
      apiUrl: run.target.apiUrl,
      workspaceId: run.target.workspaceId,
      userId: run.target.userId,
      parentId: run.target.parentId,
    };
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
    const row = onePage(old, address, link);
    const partner = other ? onePage(old, other, link) : undefined;
    const check = (client?: LiveReader): Promise<PageCheck> => {
      const compare = (plan?: Parameters<typeof checkPage>[0]['newer']) =>
        checkPage({
          old,
          row,
          newer: plan,
          newerOutput: newer,
          other: partner,
          append: flags.includes('--append'),
          client,
        });
      return newer ? withPlan(newer, compare) : compare();
    };
    // The client can write. Only its read is passed on.
    const found = flags.includes('--offline')
      ? await check()
      : await withClient(target, false, (client) =>
          check({ snapshot: (id, offset) => client.snapshot(id, offset) })
        );

    const directory = join(config.output, row.id);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    // A proposal of an earlier check may no longer hold.
    for (const name of await readdir(directory))
      if (/^repair-\d+\.json$/.test(name)) await unlink(join(directory, name));
    const files: string[] = [];
    for (const { repair } of found.proposals) {
      const file = join(directory, `repair-${files.length + 1}.json`);
      await replace(
        file,
        JSON.stringify(
          { ...(saved as object), repairPreview: repair },
          null,
          2
        ) + '\n'
      );
      files.push(file);
    }
    const report = pageCheckReport(found, {
      language: config.language,
      link,
      command: `npm run notion:check-page -w scripts -- "${path}" "${link(row.id)}"`,
      files,
    });
    await replace(join(directory, 'check.txt'), report);
    process.stdout.write(report);
  });
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
