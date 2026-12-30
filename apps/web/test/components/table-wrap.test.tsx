import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { FieldAttributes } from '@colanode/core';

import {
  mountDatabase,
  testRecord,
  testView,
  unmountDatabase,
} from '../helpers/database';

vi.mock('@colanode/ui/hooks/use-metadata', () => ({
  useMetadata: () => [undefined, vi.fn()],
}));
vi.mock('@colanode/ui/components/avatars/avatar', () => ({
  Avatar: () => null,
}));

afterEach(unmountDatabase);

const fields: FieldAttributes[] = [
  { id: 'note', type: 'text', name: 'Note', index: 'a0' },
  { id: 'link', type: 'url', name: 'Link', index: 'a1' },
];
const link = 'https://example.com/a/rather/long/address';
const records = [
  testRecord('a', 'Shot 1', {
    note: { type: 'text', value: 'One\nTwo' },
    link: { type: 'string', value: link },
  }),
  testRecord('b', 'Shot 2'),
];
const show = async (
  options: Partial<Parameters<typeof mountDatabase>[0]> = {}
) => {
  const mounted = await mountDatabase({ fields, records, ...options });
  await screen.findByText('Shot 2');
  return mounted;
};
const cell = (row: number, column: string) =>
  document
    .querySelectorAll<HTMLElement>('.database-table-row')
    [row]!.querySelector<HTMLElement>(`[data-column="${column}"]`)!;
const box = (row: number, column: string) =>
  cell(row, column).querySelector<HTMLInputElement | HTMLTextAreaElement>(
    'input, textarea'
  )!;
const setting = async () => {
  fireEvent.click(screen.getByLabelText('View settings'));
  return screen.findByRole('checkbox', { name: 'Wrap long text' });
};

describe('wrapping in a table', () => {
  it('is off until it is chosen, and is kept on the view', async () => {
    const { nodes, mutate } = await show();
    expect(cell(0, 'note')).toHaveClass('h-8');
    expect(box(0, 'link').tagName).toBe('INPUT');

    const choice = await setting();
    expect(choice).not.toBeChecked();
    fireEvent.click(choice);
    await waitFor(() => expect(cell(0, 'note')).toHaveClass('min-h-8'));
    expect(cell(0, 'note')).not.toHaveClass('h-8');
    expect(nodes.get('view')).toMatchObject({ wrapCells: true });
    await waitFor(() => expect(mutate).toHaveBeenCalledOnce());

    fireEvent.click(choice);
    await waitFor(() => expect(cell(0, 'note')).toHaveClass('h-8'));
  });

  it.each([{ locked: true }, { role: 'viewer' as const }])(
    'cannot be changed for %o',
    async (options) => {
      await show(options);
      expect(await setting()).toBeDisabled();
    }
  );

  it('is typed in as before, and an address stays one line', async () => {
    const { nodes } = await show({ views: [testView({ wrapCells: true })] });
    const address = box(0, 'link');
    expect(address.tagName).toBe('TEXTAREA');
    address.focus();
    fireEvent.change(address, { target: { value: link + '\n/more' } });
    fireEvent.keyDown(address, { key: 'Enter' });
    expect(nodes.get('a')).toMatchObject({
      fields: { link: { value: link + '/more' } },
    });
    expect(box(1, 'link')).toHaveFocus();

    fireEvent.click(screen.getByText('Shot 1'));
    fireEvent.change(box(0, 'name'), { target: { value: 'Opening\nshot' } });
    fireEvent.keyDown(box(0, 'name'), { key: 'Enter' });
    expect(nodes.get('a')).toMatchObject({ name: 'Openingshot' });
    expect(box(1, 'name')).toHaveFocus();
  });

  it('shows someone who may only look the whole text', async () => {
    await show({ views: [testView({ wrapCells: true })], role: 'viewer' });
    expect(cell(0, 'link').querySelector('p')).toHaveTextContent(link);
    expect(cell(0, 'link').querySelector('.truncate')).toBeNull();
  });
});
