import { expect, it, vi } from 'vitest';

import { NotionMigrationHandler } from '@colanode/client/handlers/mutations/workspaces/notion-migration';
import { NotionZipLogHandler } from '@colanode/client/jobs/notion-zip-log';
import { LIBRARY_DOMAIN } from '@colanode/client/types';

it('streams a report to local storage instead of loading its text into memory', async () => {
  const chunks: Uint8Array[] = [];
  const bytes = new TextEncoder().encode('{"schemaVersion":1}');
  const response = {
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    text: vi.fn(),
  };
  const get = vi.fn(async () => response);
  const app = {
    getWorkspace: () => ({
      workspaceId: 'workspace',
      account: { client: { get } },
    }),
    path: { tempFile: (name: string) => name },
    fs: {
      writeStream: async () =>
        new WritableStream<Uint8Array>({
          write(chunk) {
            chunks.push(chunk);
          },
        }),
      url: async () => 'blob:fixture',
    },
  };
  const handler = new NotionMigrationHandler(app as never);
  const result = await handler.handleMutation({
    type: 'notion.migration',
    action: 'report',
    userId: 'editor',
    runId: 'run',
  });
  expect(result.reportUrl).toBe('blob:fixture');
  expect(chunks).toEqual([bytes]);
  expect(response.text).not.toHaveBeenCalled();
});

it('retries a pending ZIP mapping after sync and stops after an explicitly deleted record', async () => {
  const post = vi
    .fn()
    .mockRejectedValueOnce({ response: { status: 404 } })
    .mockResolvedValueOnce({})
    .mockRejectedValueOnce({ response: { status: 410 } });
  const handler = new NotionZipLogHandler({
    getWorkspace: () => ({
      workspaceId: 'workspace',
      account: { client: { post }, server: { domain: 'server.test' } },
    }),
  } as never);
  const input = {
    type: 'notion.zip-log' as const,
    action: 'zip-records' as const,
    userId: 'editor',
    databaseId: 'database',
    runId: 'fixed-run',
    entries: [],
  };
  expect(await handler.handleJob(input)).toEqual({
    type: 'retry',
    delay: 30000,
  });
  expect(await handler.handleJob(input)).toEqual({ type: 'success' });
  expect(await handler.handleJob(input)).toEqual({ type: 'cancel' });
  expect(
    post.mock.calls.every(([, options]) => options.json.runId === 'fixed-run')
  ).toBe(true);
});

it('drops a ZIP mapping of a library, which has no server to send it to', async () => {
  const post = vi.fn();
  const handler = new NotionZipLogHandler({
    getWorkspace: () => ({
      workspaceId: 'workspace',
      account: { client: { post }, server: { domain: LIBRARY_DOMAIN } },
    }),
  } as never);
  expect(
    await handler.handleJob({
      type: 'notion.zip-log',
      action: 'zip-records',
      userId: 'editor',
      databaseId: 'database',
      entries: [],
    })
  ).toEqual({ type: 'cancel' });
  expect(post).not.toHaveBeenCalled();
});
