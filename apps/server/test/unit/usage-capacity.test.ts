import { sql } from 'kysely';
import { expect, it } from 'vitest';

import { database } from '@colanode/server/data/database';
import { readCapacity } from '@colanode/server/lib/usage/capacity';

const zeros = {
  nodes: '0',
  records: '0',
  nodeBytes: '0',
  documentBytes: '0',
  files: '0',
  fileBytes: '0',
  movedFileBytes: '0',
  historyBytes: '0',
};

it('rolls up payloads by current Space, Workspace, and server without fanout', async () => {
  await database.transaction().execute(async (trx) => {
    for (const table of [
      'workspaces',
      'nodes',
      'documents',
      'uploads',
      'node_updates',
      'document_updates',
    ]) {
      await sql`CREATE TEMP TABLE ${sql.id(table)} (
        LIKE ${sql.id('public', table)} INCLUDING DEFAULTS INCLUDING GENERATED
      ) ON COMMIT DROP`.execute(trx);
    }

    expect(await readCapacity(trx)).toEqual([
      { workspaceId: '', spaceId: '', ...zeros },
    ]);

    await sql`
      INSERT INTO workspaces (id, name, created_at, created_by, status) VALUES
        ('w1', 'Fixture 1', now(), 'fixture', 1),
        ('w2', 'Fixture 2', now(), 'fixture', 1),
        ('empty', 'Empty', now(), 'fixture', 1);

      INSERT INTO nodes (id, root_id, workspace_id, revision, attributes, created_at, created_by) VALUES
        ('a', 'a', 'w1', 1, '{"type":"space"}', now(), 'fixture'),
        ('b', 'b', 'w1', 1, '{"type":"space"}', now(), 'fixture'),
        ('record', 'a', 'w1', 1, '{"type":"record","name":"東"}', now(), 'fixture'),
        ('file', 'a', 'w1', 1, '{"type":"file"}', now(), 'fixture'),
        ('pending', 'a', 'w1', 1, '{"type":"file"}', now(), 'fixture'),
        ('chat', 'chat', 'w1', 1, '{"type":"chat"}', now(), 'fixture'),
        ('chat-record', 'chat', 'w1', 1, '{"type":"record"}', now(), 'fixture'),
        ('other', 'other', 'w2', 1, '{"type":"space"}', now(), 'fixture');

      INSERT INTO documents (id, workspace_id, revision, content, created_at, created_by) VALUES
        ('record', 'w1', 1, '{"title":"東"}', now(), 'fixture'),
        ('other', 'w1', 1, '{}', now(), 'fixture');

      INSERT INTO uploads (file_id, upload_id, workspace_id, root_id, mime_type, size,
        path, version_id, created_at, created_by, uploaded_at) VALUES
        ('file', 'done', 'w1', 'b', 'application/octet-stream', 9007199254740993,
          'fixture', 'fixture', now(), 'fixture', now()),
        ('pending', 'pending', 'w1', 'a', 'application/octet-stream', 100,
          'fixture', 'fixture', now(), 'fixture', NULL),
        ('detached', 'done', 'w1', 'a', 'application/octet-stream', 7,
          'fixture', 'fixture', now(), 'fixture', now());

      INSERT INTO node_updates (id, node_id, root_id, workspace_id, revision, data,
        merged_updates, created_at, created_by) VALUES
        ('n1', 'record', 'b', 'w1', 1, decode('0102', 'hex'), '[]', now(), 'fixture'),
        ('n2', 'record', 'b', 'w1', 2, decode('03', 'hex'), NULL, now(), 'fixture'),
        ('n3', 'missing', 'a', 'w1', 3, decode('0102030405', 'hex'), NULL, now(), 'fixture');

      INSERT INTO document_updates (id, document_id, root_id, workspace_id, revision,
        data, created_at, created_by) VALUES
        ('d1', 'record', 'b', 'w1', 1, decode('010203', 'hex'), now(), 'fixture'),
        ('d2', 'record', 'b', 'w1', 2, decode('01020304', 'hex'), now(), 'fixture');
    `.execute(trx);

    // Sizes are what PostgreSQL keeps on disk for each value.
    const stored = async (table: string, column: string, ids: string[]) => {
      const { rows } = await sql<{ bytes: string }>`
        SELECT sum(pg_column_size(${sql.ref(column)}))::text AS bytes
        FROM ${sql.id(table)} WHERE id = ANY(${ids})`.execute(trx);
      return Number(rows[0]!.bytes);
    };
    const nodeSpaceBytes = await stored('nodes', 'attributes', ['b']);
    const spaceANodeBytes = await stored('nodes', 'attributes', [
      'a',
      'record',
      'file',
      'pending',
    ]);
    const workspaceNodeBytes =
      spaceANodeBytes +
      nodeSpaceBytes +
      (await stored('nodes', 'attributes', ['chat', 'chat-record']));
    const documentBytes = await stored('documents', 'content', ['record']);
    const emptyBytes = await stored('documents', 'content', ['other']);
    const spaceAHistory =
      (await stored('node_updates', 'data', ['n1', 'n2'])) +
      (await stored('node_updates', 'merged_updates', ['n1'])) +
      (await stored('document_updates', 'data', ['d1', 'd2']));
    const lostHistory = await stored('node_updates', 'data', ['n3']);
    const workspaceTotals = {
      nodes: '7',
      records: '2',
      nodeBytes: String(workspaceNodeBytes),
      documentBytes: String(documentBytes + emptyBytes),
      files: '2',
      fileBytes: '9007199254741000',
      movedFileBytes: '0',
      historyBytes: String(spaceAHistory + lostHistory),
    };
    const singleSpaceTotals = {
      ...zeros,
      nodes: '1',
      nodeBytes: String(nodeSpaceBytes),
    };

    const rows = await readCapacity(trx);
    expect(rows).toEqual(
      expect.arrayContaining([
        {
          workspaceId: '',
          spaceId: '',
          ...workspaceTotals,
          nodes: '8',
          nodeBytes: String(workspaceNodeBytes + nodeSpaceBytes),
        },
        { workspaceId: 'empty', spaceId: '', ...zeros },
        { workspaceId: 'w1', spaceId: '', ...workspaceTotals },
        {
          workspaceId: 'w1',
          spaceId: 'a',
          nodes: '4',
          records: '1',
          nodeBytes: String(spaceANodeBytes),
          documentBytes: String(documentBytes),
          files: '1',
          fileBytes: '9007199254740993',
          movedFileBytes: '0',
          historyBytes: String(spaceAHistory),
        },
        { workspaceId: 'w1', spaceId: 'b', ...singleSpaceTotals },
        { workspaceId: 'w2', spaceId: '', ...singleSpaceTotals },
        { workspaceId: 'w2', spaceId: 'other', ...singleSpaceTotals },
      ])
    );
    expect(rows).toHaveLength(7);
  });
});

it('counts a large body at its stored size without expanding it', async () => {
  await database.transaction().execute(async (trx) => {
    for (const table of [
      'workspaces',
      'nodes',
      'documents',
      'uploads',
      'node_updates',
      'document_updates',
    ])
      await sql`CREATE TEMP TABLE ${sql.id(table)} (
        LIKE ${sql.id('public', table)} INCLUDING DEFAULTS INCLUDING GENERATED
      ) ON COMMIT DROP`.execute(trx);
    await sql`
      INSERT INTO documents (id, workspace_id, revision, content, created_at, created_by)
      VALUES ('d', 'w', 1, jsonb_build_object('text', repeat('sample ', 100000)), now(), 'fixture')
    `.execute(trx);
    const total = (await readCapacity(trx)).find((row) => !row.workspaceId);
    const bytes = Number(total?.documentBytes);
    expect(bytes).toBeGreaterThan(0);
    expect(bytes).toBeLessThan(100_000);
  });
});
