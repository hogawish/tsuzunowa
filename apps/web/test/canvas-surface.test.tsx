import {
  fireEvent,
  render,
  screen,
  waitFor,
  cleanup,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CanvasOperation } from '@colanode/core';
import { CanvasSurface } from '@colanode/ui/components/databases/canvas/canvas-surface';

afterEach(cleanup);
const records = [
  { id: 'a', name: '原画' },
  { id: 'b', name: '背景' },
];
const base = {
  records,
  canEdit: true,
  renderLink: (record: { id: string; name: string }) => (
    <a href={`/record/${record.id}`}>{record.name}</a>
  ),
};

describe('canvas interaction', () => {
  it('opens source records and saves keyboard placement independently of record contents', async () => {
    const onChange = vi.fn().mockResolvedValue(undefined);
    render(<CanvasSurface {...base} onChange={onChange} />);
    expect(screen.getByRole('link', { name: '原画' })).toHaveAttribute(
      'href',
      '/record/a'
    );
    fireEvent.keyDown(screen.getByRole('button', { name: 'Move 原画' }), {
      key: 'ArrowRight',
    });
    await waitFor(() =>
      expect(onChange).toHaveBeenCalledWith({
        action: 'move',
        recordId: 'a',
        position: { x: 58, y: 48 },
      })
    );
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Saved on this device'
    );
  });

  it('adds and relabels a connection, and rejects a self connection', async () => {
    const onChange = vi
      .fn<(operation: CanvasOperation) => Promise<void>>()
      .mockResolvedValue(undefined);
    const view = render(<CanvasSurface {...base} onChange={onChange} />);
    fireEvent.change(screen.getByLabelText('Connection source'), {
      target: { value: 'a' },
    });
    fireEvent.change(screen.getByLabelText('Connection target'), {
      target: { value: 'a' },
    });
    expect(
      screen.getByRole('button', { name: 'Add connection' })
    ).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Connection target'), {
      target: { value: 'b' },
    });
    fireEvent.change(screen.getByLabelText('Connection label'), {
      target: { value: '先に確認' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add connection' }));
    await waitFor(() => expect(onChange).toHaveBeenCalledOnce());
    const operation = onChange.mock.calls[0]![0];
    expect(operation.action).toBe('connect');
    view.rerender(
      <CanvasSurface
        {...base}
        onChange={onChange}
        canvas={{
          connections: {
            edge: { source: 'a', target: 'b', label: '先に確認' },
          },
        }}
      />
    );
    fireEvent.click(
      screen.getByRole('button', { name: 'Connection: 先に確認' })
    );
    fireEvent.change(screen.getByLabelText('Connection label'), {
      target: { value: '承認後' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save label' }));
    await waitFor(() =>
      expect(onChange).toHaveBeenLastCalledWith({
        action: 'connect',
        id: 'edge',
        connection: { source: 'a', target: 'b', label: '承認後' },
      })
    );
  });

  it('shows a save failure and preserves persisted positions', async () => {
    const onChange = vi.fn().mockRejectedValue(new Error('Permission changed'));
    render(
      <CanvasSurface
        {...base}
        onChange={onChange}
        canvas={{ positions: { a: { x: 100, y: 100 } } }}
      />
    );
    fireEvent.keyDown(screen.getByRole('button', { name: 'Move 原画' }), {
      key: 'ArrowDown',
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Permission changed'
    );
    expect(screen.getAllByRole('article')[0]!.style.top).not.toBe('110px');
  });

  it('does not expose labels for missing records and disables all editing for viewers', () => {
    const onChange = vi.fn();
    render(
      <CanvasSurface
        {...base}
        canEdit={false}
        onChange={onChange}
        canvas={{
          connections: {
            hidden: {
              source: 'a',
              target: 'private-record',
              label: '内部情報',
            },
          },
        }}
      />
    );
    expect(screen.queryByText('内部情報')).toBeNull();
    expect(screen.queryByLabelText('Connection source')).toBeNull();
    expect(screen.getByRole('button', { name: 'Move 原画' })).toBeDisabled();
    fireEvent.keyDown(screen.getByRole('button', { name: 'Move 原画' }), {
      key: 'ArrowRight',
    });
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Zoom in' })).toBeEnabled();
  });
});
