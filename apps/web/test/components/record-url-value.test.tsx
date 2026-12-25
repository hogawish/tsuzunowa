import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import type { UrlFieldAttributes } from '@colanode/core';
import { RecordUrlValue } from '@colanode/ui/components/records/values/record-url-value';

const state = vi.hoisted(() => ({ value: '' }));
vi.mock('@colanode/ui/contexts/record', () => ({
  useRecord: () => ({ canEdit: true }),
}));
vi.mock('@colanode/ui/hooks/use-record-field', () => ({
  useRecordField: () => ({
    value: { type: 'string', value: state.value },
    setValue: vi.fn(),
    clearValue: vi.fn(),
  }),
}));
vi.mock('@colanode/ui/components/ui/hover-card', () => {
  const Show = ({
    children,
    className,
  }: {
    children: React.ReactNode;
    className?: string;
  }) => <div className={className}>{children}</div>;
  return { HoverCard: Show, HoverCardTrigger: Show, HoverCardContent: Show };
});

const openExternalUrl = vi.fn();
const field = { id: 'linkfd', type: 'url', name: 'Link', index: 'a' };
const show = (value: string) => {
  state.value = value;
  render(<RecordUrlValue field={field as UrlFieldAttributes} />);
  return screen.getByText(value, { selector: 'a' });
};

beforeEach(() => {
  openExternalUrl.mockClear();
  window.colanode = { openExternalUrl } as unknown as typeof window.colanode;
});

it.each([
  'http://example.com/a',
  'https://example.com/a',
  'mailto:person@example.com',
  'tel:0300000000',
])('offers to open %s', (value) => {
  const link = show(value);
  expect(link.parentElement).not.toHaveClass('hidden');
  fireEvent.click(link);
  expect(openExternalUrl).toHaveBeenCalledExactlyOnceWith(value);
});

it.each([
  'file://server/share/a.txt',
  'data:text/plain,a',
  'ftp://example.com',
])('shows %s as text only', (value) => {
  const link = show(value);
  expect(link.parentElement).toHaveClass('hidden');
  fireEvent.click(link);
  expect(openExternalUrl).not.toHaveBeenCalled();
  expect(screen.getByRole('textbox')).toHaveValue(value);
});
