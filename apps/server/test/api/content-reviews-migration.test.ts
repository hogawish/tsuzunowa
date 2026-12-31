import { randomUUID } from 'node:crypto';

import { Migrator, sql } from 'kysely';
import { afterAll, expect, it, vi } from 'vitest';

import { generateId, IdType, type NodeAttributes } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { databaseMigrations } from '@colanode/server/data/migrations';
import { createNode } from '@colanode/server/lib/nodes';

import { buildTestApp } from '../helpers/app';
import { createAccount, createUser, createWorkspace } from '../helpers/seed';

// The schema goes back and forth here, so this has a database of its own.
await vi.hoisted(async () => {
  const { default: pg } = await import('pg');
  const url = new URL(process.env.POSTGRES_URL!);
  const client = new pg.Client({ connectionString: url.href });
  await client.connect();
  await client.query('DROP DATABASE IF EXISTS content_reviews_migration');
  await client.query('CREATE DATABASE content_reviews_migration');
  await client.end();
  url.pathname = '/content_reviews_migration';
  process.env.POSTGRES_URL = url.href;
});

const before = '00091_create_server_setup';
const after = '00092_keep_content_reviews';
const migrator = new Migrator({
  db: database,
  provider: { getMigrations: async () => databaseMigrations },
});

const app = buildTestApp();
afterAll(() => app.close());

it('keeps what is recorded, and refuses to drop it on the way back', async () => {
  expect((await migrator.migrateTo(before)).error).toBeUndefined();
  const account = await createAccount();
  const workspace = await createWorkspace({ createdBy: account.id });
  const admin = await createUser({
    workspaceId: workspace.id,
    account,
    role: 'owner',
  });
  const add = async (type: IdType, attributes: object, root?: string) => {
    const nodeId = generateId(type);
    const created = await createNode({
      nodeId,
      rootId: root ?? nodeId,
      workspaceId: workspace.id,
      userId: admin.id,
      attributes: attributes as NodeAttributes,
    });
    expect(created).toBe(true);
    return nodeId;
  };
  const space = (name: string) =>
    add(IdType.Space, {
      type: 'space',
      name,
      visibility: 'private',
      collaborators: { [admin.id]: 'admin' },
    });
  const source = await space('Production');
  const target = await space('Published');
  const page = await add(
    IdType.Page,
    { type: 'page', name: 'Draft', parentId: source },
    source
  );
  const reviewId = randomUUID();
  const published = await add(
    IdType.Page,
    {
      type: 'page',
      name: 'Draft · v1',
      parentId: target,
      publicationId: reviewId,
    },
    target
  );
  const review = {
    id: reviewId,
    workspace_id: workspace.id,
    node_id: page,
    target_space_id: target,
    version: 1,
    status: 'published' as const,
    snapshot: JSON.stringify({
      attributes: { type: 'page', name: 'Draft', parentId: source },
      content: { type: 'rich_text', blocks: {} },
    }),
    submitted_by: admin.id,
    submitted_at: new Date(),
    decided_by: admin.id,
    decided_at: new Date(),
    comment: 'Looks good',
    published_node_id: published,
  };
  await database
    .insertInto('content_reviews')
    .values([
      review,
      {
        ...review,
        id: randomUUID(),
        version: 2,
        status: 'approved' as const,
        published_node_id: null,
      },
    ])
    .execute();
  const rows = async () =>
    (
      await sql<Record<string, unknown>>`
        SELECT * FROM content_reviews ORDER BY version`.execute(database)
    ).rows;
  const recorded = await rows();
  expect(recorded).toHaveLength(2);

  const unmarked = { source_deleted_at: null, target_deleted_at: null };
  expect((await migrator.migrateTo(after)).error).toBeUndefined();
  expect(await rows()).toEqual(
    recorded.map((row) => ({ ...row, ...unmarked }))
  );

  // Nothing has been deleted, so it can go back and forth.
  expect((await migrator.migrateTo(before)).error).toBeUndefined();
  expect(await rows()).toEqual(recorded);
  expect((await migrator.migrateTo(after)).error).toBeUndefined();

  await database.deleteFrom('nodes').where('id', '=', page).execute();
  const kept = await rows();
  expect(kept).toEqual([
    { ...recorded[0], ...unmarked, source_deleted_at: expect.any(Date) },
  ]);
  expect((await migrator.migrateTo(before)).error).toMatchObject({
    message: expect.stringContaining('(1 left)'),
  });
  expect(await rows()).toEqual(kept);
}, 60_000);
