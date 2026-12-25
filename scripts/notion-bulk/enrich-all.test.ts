import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  enrichmentRunFile,
  enrichmentRunSchema,
  type EnrichmentRun,
} from './enrich-all';

// The runner is given the work to do, so these stand in for one database's
// enrichment: what matters here is the order, the resuming and the report.
type Call = { databaseId: string; dataSourceId: string };

const id = (character: string) => character.repeat(28);
const source = (character: string) => character.repeat(32);

async function withOutput<T>(run: (output: string) => Promise<T>) {
  const output = await mkdtemp(join(tmpdir(), 'enrich-all-'));
  try {
    return await run(output);
  } finally {
    await rm(output, { recursive: true, force: true });
  }
}

const read = async (output: string) =>
  enrichmentRunSchema.parse(
    JSON.parse(await readFile(enrichmentRunFile(output), 'utf8'))
  );

/** The runner with its one-database work replaced. */
async function runWith(
  output: string,
  databases: Call[],
  each: (database: Call) => Promise<Record<string, number>>,
  dryRun = false
) {
  const module = await import('./enrich-all');
  const enrich = module.enrichDatabases as unknown as (
    ...args: unknown[]
  ) => Promise<EnrichmentRun>;
  const calls: string[] = [];
  const fake = {
    async enrichOne(database: Call) {
      calls.push(database.databaseId);
      return each(database);
    },
  };
  const run = await enrich(
    // The runner reaches none of these: the work itself is replaced below.
    null,
    null,
    null,
    databases,
    output,
    dryRun,
    undefined,
    undefined,
    fake.enrichOne
  );
  return { run, calls };
}

test('every database is enriched in turn, and a failure stops only itself', async () => {
  await withOutput(async (output) => {
    const databases = [
      { databaseId: id('a'), dataSourceId: source('a') },
      { databaseId: id('b'), dataSourceId: source('b') },
      { databaseId: id('c'), dataSourceId: source('c') },
    ];
    const { run, calls } = await runWith(
      output,
      databases,
      async (database) => {
        if (database.databaseId === id('b')) throw new Error('Notion said no.');
        return { fieldsAdded: 1 };
      }
    );
    assert.deepEqual(calls, [id('a'), id('b'), id('c')]);
    assert.deepEqual(
      run.results.map(({ databaseId, counts, error }) => [
        databaseId,
        counts ? 'done' : error,
      ]),
      [
        [id('a'), 'done'],
        [id('b'), 'Notion said no.'],
        [id('c'), 'done'],
      ]
    );
    // What it finished is on disk, not only in the answer.
    assert.equal((await read(output)).results.length, 3);
  });
});

test('a run resumes, asking Notion again only for what it did not finish', async () => {
  await withOutput(async (output) => {
    const databases = [
      { databaseId: id('a'), dataSourceId: source('a') },
      { databaseId: id('b'), dataSourceId: source('b') },
    ];
    await runWith(output, databases, async (database) => {
      if (database.databaseId === id('b')) throw new Error('Notion said no.');
      return { fieldsAdded: 1 };
    });
    const second = await runWith(output, databases, async () => ({
      fieldsAdded: 2,
    }));
    // Only the one that failed is asked for again.
    assert.deepEqual(second.calls, [id('b')]);
    assert.deepEqual(
      second.run.results.map(({ counts }) => counts),
      [{ fieldsAdded: 1 }, { fieldsAdded: 2 }]
    );
  });
});

test('a dry run is never taken for the real one', async () => {
  await withOutput(async (output) => {
    const databases = [{ databaseId: id('a'), dataSourceId: source('a') }];
    await runWith(output, databases, async () => ({ wouldAdd: 1 }), true);
    // Looking at a database proves nothing about having changed it.
    const real = await runWith(output, databases, async () => ({
      fieldsAdded: 1,
    }));
    assert.deepEqual(real.calls, [id('a')]);
    assert.equal(real.run.dryRun, false);
  });
});

test('the same database twice in one list is refused', async () => {
  await withOutput(async (output) => {
    await assert.rejects(
      runWith(
        output,
        [
          { databaseId: id('a'), dataSourceId: source('a') },
          { databaseId: id('a'), dataSourceId: source('b') },
        ],
        async () => ({ fieldsAdded: 1 })
      ),
      /listed twice/
    );
  });
});
