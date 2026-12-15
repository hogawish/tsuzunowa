import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import type { NotionMigrationInput } from '@colanode/client/mutations';
import type { LocalDatabaseNode } from '@colanode/client/types';
import { NotionEnrichmentDialog } from '@colanode/ui/components/databases/notion-enrichment-dialog';
import { WorkspaceNotionConnections } from '@colanode/ui/components/workspaces/workspace-notion-connections';

vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({ userId: 'editor', workspaceId: 'workspace' }),
}));
const database = {
  id: 'db',
  type: 'database',
  name: 'Imported',
  nameField: { name: 'Name' },
  fields: {
    key: { id: 'key', type: 'text', name: 'Business key', index: 'a0' },
  },
} as unknown as LocalDatabaseNode;
const run = {
  id: 'run',
  databaseId: 'db',
  kind: 'enrich',
  status: 'ready',
  phase: 'plan',
  planHash: 'a'.repeat(64),
  entries: 2,
  bytes: 123,
  createdAt: '2026-12-15',
  updatedAt: '2026-12-15',
  error: null,
};

it('requires an explicit connection and row matching before preview, and applies only after review', async () => {
  const executeMutation = vi.fn(async (input: NotionMigrationInput) => ({
    success: true,
    output:
      input.action === 'connections'
        ? {
            connections: [
              { id: 'connection', name: 'Company test', enabled: true },
            ],
          }
        : input.action === 'runs'
          ? { runs: [] }
          : input.action === 'source'
            ? {
                dataSourceId: 'source',
                properties: [
                  { id: 'source-key', name: 'Ticket', type: 'rich_text' },
                ],
                sources: [],
              }
            : input.action === 'preview'
              ? { run }
              : input.action === 'run'
                ? {
                    run,
                    counts: [
                      { kind: 'binding', state: 'confirmed', count: '1' },
                    ],
                    entries: [
                      {
                        key: 'binding/row',
                        kind: 'binding',
                        state: 'confirmed',
                        sourceId: 'c'.repeat(32),
                        destinationId: 'record',
                        data: { matchKey: '["KEY-1"]' },
                      },
                    ],
                  }
                : { run: { ...run, status: 'queued' } },
  }));
  window.colanode = { executeMutation } as never;
  render(<NotionEnrichmentDialog database={database} onClose={() => {}} />);
  await screen.findByRole('option', { name: 'Company test' });
  expect(
    screen.getByRole('button', { name: 'Read source columns' })
  ).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Notion connection'), {
    target: { value: 'connection' },
  });
  fireEvent.change(screen.getByLabelText('Source Notion database URL'), {
    target: { value: 'https://notion.so/source' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Read source columns' }));
  const match = await screen.findByLabelText('Match Business key');
  expect(
    screen.getByRole('button', { name: 'Create preview (no database writes)' })
  ).toBeDisabled();
  fireEvent.change(match, { target: { value: 'source-key' } });
  fireEvent.click(
    screen.getByRole('button', { name: 'Create preview (no database writes)' })
  );
  await screen.findByText('Matched ["KEY-1"]');
  expect(screen.getByRole('link', { name: 'Open source' })).toHaveAttribute(
    'href',
    'https://www.notion.so/' + 'c'.repeat(32)
  );
  expect(
    screen.getByRole('link', { name: 'Open destination' })
  ).toHaveAttribute('href', '/workspace/record');
  expect(
    executeMutation.mock.calls.some(([input]) => input.action === 'apply')
  ).toBe(false);
  fireEvent.click(
    screen.getByRole('button', { name: 'Apply reviewed changes' })
  );
  await waitFor(() =>
    expect(executeMutation).toHaveBeenCalledWith({
      type: 'notion.migration',
      userId: 'editor',
      action: 'apply',
      runId: 'run',
      planHash: run.planHash,
    })
  );
});

it('shows record contents and size, and requires explicit confirmation before deletion', async () => {
  const executeMutation = vi.fn(async (input: NotionMigrationInput) => ({
    success: true,
    output:
      input.action === 'connections'
        ? { connections: [], configured: true }
        : input.action === 'runs'
          ? { runs: [run] }
          : input.action === 'run'
            ? {
                run,
                entries: [
                  {
                    key: 'difference',
                    kind: 'difference',
                    state: 'confirmed',
                    data: { code: 'row-match-ambiguous' },
                  },
                ],
              }
            : {},
  }));
  window.colanode = { executeMutation } as never;
  render(<WorkspaceNotionConnections />);
  fireEvent.click(
    await screen.findByRole('button', { name: /2026-12-15.*ready/ })
  );
  await screen.findByText(/row-match-ambiguous/);
  fireEvent.click(
    screen.getByRole('button', { name: 'Delete saved migration record…' })
  );
  expect(
    executeMutation.mock.calls.some(([input]) => input.action === 'delete')
  ).toBe(false);
  expect(screen.getByText(/Delete 2 saved entries/)).toBeInTheDocument();
  fireEvent.click(
    screen.getByRole('button', { name: 'Confirm migration record deletion' })
  );
  await waitFor(() =>
    expect(executeMutation).toHaveBeenCalledWith({
      type: 'notion.migration',
      userId: 'editor',
      action: 'delete',
      runId: 'run',
    })
  );
});

it('registers a named connection without retaining the entered token after submission', async () => {
  const executeMutation = vi.fn(async (input: NotionMigrationInput) => ({
    success: true,
    output:
      input.action === 'connections'
        ? { connections: [], configured: true }
        : input.action === 'runs'
          ? { runs: [] }
          : { id: 'connection' },
  }));
  window.colanode = { executeMutation } as never;
  render(<WorkspaceNotionConnections />);
  fireEvent.change(screen.getByLabelText('Connection name'), {
    target: { value: 'Company fixture' },
  });
  const token = screen.getByLabelText('Notion internal connection token');
  fireEvent.change(token, { target: { value: 'synthetic-token' } });
  fireEvent.click(
    screen.getByRole('button', { name: 'Test and register connection' })
  );
  await waitFor(() => expect(token).toHaveValue(''));
  expect(executeMutation).toHaveBeenCalledWith({
    type: 'notion.migration',
    userId: 'editor',
    action: 'connection.create',
    name: 'Company fixture',
    token: 'synthetic-token',
  });
});
