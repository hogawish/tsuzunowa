import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

import type { LocalFileNode } from '@colanode/client/types';
import { FileStatus } from '@colanode/core';
import { FileBlock } from '@colanode/ui/components/files/file-block';
import { FileContainer } from '@colanode/ui/components/files/file-container';

const state = vi.hoisted(() => ({
  file: undefined as unknown,
  caughtUp: true as boolean | undefined,
}));

vi.mock('@tanstack/react-db', () => ({
  eq: vi.fn(),
  useLiveQuery: () => ({ data: state.file, isLoading: false }),
}));
vi.mock('@colanode/ui/hooks/use-live-query', () => ({
  useLiveQuery: () => ({ data: null, isPending: false }),
}));
vi.mock('@colanode/ui/hooks/use-metadata', () => ({
  useMetadata: () => [state.caughtUp, vi.fn()],
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({ userId: 'user', collections: { nodes: {} } }),
}));
vi.mock('@colanode/ui/components/ui/link', () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
}));
vi.mock('@colanode/ui/components/files/file-save-button', () => ({
  FileSaveButton: () => null,
}));
vi.mock('@colanode/ui/components/files/file-sidebar', () => ({
  FileSidebar: () => null,
}));

const file = (changes: Partial<LocalFileNode> = {}) =>
  ({
    id: 'file',
    type: 'file',
    rootId: 'root',
    name: 'drawings.zip',
    mimeType: 'application/zip',
    subtype: 'other',
    size: 30 * 1024 ** 2,
    status: FileStatus.Pending,
    ...changes,
  }) as LocalFileNode;

beforeEach(() => {
  state.caughtUp = true;
});

it('says on the page that a document is there without its contents', () => {
  state.file = file();
  render(<FileBlock id="file" />);
  expect(screen.getByText('drawings.zip')).toBeTruthy();
  expect(screen.getByText('Contents not uploaded (30 MB)')).toBeTruthy();
});

it('names an image or video whose contents are missing', () => {
  state.file = file({
    name: 'tour.mp4',
    subtype: 'video',
    mimeType: 'video/mp4',
  });
  render(<FileBlock id="file" />);
  expect(screen.getByText('tour.mp4')).toBeTruthy();
  expect(screen.getByText(/have not been uploaded.*30 MB/)).toBeTruthy();
});

it('leaves a file with its contents, or one still being read, as it was', () => {
  state.file = file({ status: FileStatus.Ready });
  const { unmount } = render(<FileBlock id="file" />);
  expect(screen.getByText('application/zip')).toBeTruthy();
  unmount();
  state.file = file();
  state.caughtUp = undefined;
  render(<FileBlock id="file" />);
  expect(screen.getByText('application/zip')).toBeTruthy();
  expect(screen.queryByText(/not uploaded/)).toBeNull();
});

it('says so again when the file is opened', () => {
  render(<FileContainer file={file()} />);
  expect(screen.getByText('drawings.zip')).toBeTruthy();
  expect(screen.getByText(/have not been uploaded.*30 MB/)).toBeTruthy();
});
