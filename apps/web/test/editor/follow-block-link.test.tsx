import { fireEvent, render, screen } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import TiptapDocument from '@tiptap/extension-document';
import TiptapParagraph from '@tiptap/extension-paragraph';
import TiptapText from '@tiptap/extension-text';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { LinkMark } from '@colanode/ui/editor/extensions/link';
import { useFollowBlockLink } from '@colanode/ui/hooks/use-follow-block-link';

const state = vi.hoisted(() => ({
  location: { pathname: '/workspace/viewerus/shared/pagepg', hash: '' },
  navigate: vi.fn(),
  openInNewTab: false,
}));
vi.mock('@tanstack/react-router', () => ({
  useRouter: () => ({
    state: { location: state.location },
    navigate: state.navigate,
  }),
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({ workspaceId: 'testwc', userId: 'viewerus' }),
}));
vi.mock('@colanode/ui/contexts/page-link-preference', () => ({
  usePageLinkPreference: () => ({ openInNewTab: state.openInNewTab }),
}));

const Document = ({ href }: { href: string }) => {
  const follow = useFollowBlockLink();
  return (
    <div onClickCapture={follow}>
      <a href={href} target="_blank">
        <span>Jump</span>
      </a>
      <details>
        <summary>Toggle</summary>
        <p data-document-block="targetbl">Target</p>
      </details>
    </div>
  );
};

beforeEach(() => {
  state.navigate.mockClear();
  state.openInNewTab = false;
  state.location = { pathname: '/workspace/viewerus/shared/pagepg', hash: '' };
  HTMLElement.prototype.scrollIntoView = vi.fn();
});

describe('in-tab block navigation', () => {
  it('follows a canonical same-page link without leaving the shared view', () => {
    render(<Document href="/testwc/pagepg#block=targetbl" />);
    expect(fireEvent.click(screen.getByText('Jump'))).toBe(false);
    expect(state.navigate).toHaveBeenCalledWith({
      to: '/workspace/$userId/shared/$pageId',
      params: { userId: 'viewerus', pageId: 'pagepg' },
      hash: 'block=targetbl',
      hashScrollIntoView: false,
      resetScroll: false,
      mask: {
        to: '/$workspaceId/shared/$pageId',
        params: { workspaceId: 'testwc', pageId: 'pagepg' },
        hash: 'block=targetbl',
      },
    });
  });

  it('reveals the same target again after scrolling away', () => {
    state.location.hash = 'block=targetbl';
    render(<Document href="/testwc/pagepg#block=targetbl" />);
    fireEvent.click(screen.getByText('Jump'));
    expect(state.navigate).not.toHaveBeenCalled();
    expect(screen.getByText('Target').closest('details')).toHaveAttribute(
      'open'
    );
    expect(HTMLElement.prototype.scrollIntoView).toHaveBeenCalledOnce();
  });

  it('leaves external links to the browser', () => {
    render(
      <Document href="https://example.com/testwc/pagepg#block=targetbl" />
    );
    expect(fireEvent.click(screen.getByText('Jump'))).toBe(true);
    expect(state.navigate).not.toHaveBeenCalled();
  });

  it('opens a new tab when a modifier requests one', () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    try {
      render(<Document href="/testwc/pagepg#block=targetbl" />);
      expect(fireEvent.click(screen.getByText('Jump'), { ctrlKey: true })).toBe(
        false
      );
      expect(open).toHaveBeenCalledWith(
        new URL('/testwc/pagepg#block=targetbl', window.location.href).href,
        '_blank',
        'noopener,noreferrer'
      );
      expect(state.navigate).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
    }
  });
  it('opens a pasted page reference in the current tab', () => {
    render(<Document href="/testwc/shared/otherpg" />);
    expect(fireEvent.click(screen.getByText('Jump'))).toBe(false);
    expect(state.navigate).toHaveBeenCalledWith(
      expect.objectContaining({
        to: '/workspace/$userId/shared/$pageId',
        params: { userId: 'viewerus', pageId: 'otherpg' },
        resetScroll: true,
      })
    );
  });

  it('navigates a plain pasted page URL in the current tab', () => {
    render(<Document href="/testwc/otherpg" />);
    expect(fireEvent.click(screen.getByText('Jump'))).toBe(false);
    expect(state.navigate).toHaveBeenCalledWith(
      expect.objectContaining({
        to: '/workspace/$userId/$nodeId',
        params: { userId: 'viewerus', nodeId: 'otherpg' },
      })
    );
  });

  it.each(['tasksdb', 'rowrc', 'plansfl'])(
    'opens %s in the current tab as well, like a page',
    (nodeId) => {
      render(<Document href={`/testwc/${nodeId}`} />);
      expect(fireEvent.click(screen.getByText('Jump'))).toBe(false);
      expect(state.navigate).toHaveBeenCalledWith(
        expect.objectContaining({
          to: '/workspace/$userId/$nodeId',
          params: { userId: 'viewerus', nodeId },
        })
      );
    }
  );

  it('leaves other addresses of the app to the browser', () => {
    render(<Document href="/testwc/someoneus" />);
    expect(fireEvent.click(screen.getByText('Jump'))).toBe(true);
    expect(state.navigate).not.toHaveBeenCalled();
  });

  it('suppresses the mouseup popup only when the editor has a document link handler', () => {
    const root = document.createElement('div');
    root.dataset.documentLinkNavigation = '';
    document.body.append(root);
    const editor = new Editor({
      element: root,
      extensions: [TiptapDocument, TiptapParagraph, TiptapText, LinkMark],
      content: '<p><a href="/testwc/otherpg" target="_blank">Jump</a></p>',
    });
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    try {
      const link = root.querySelector('a')!;
      const event = new MouseEvent('mouseup', { button: 0 });
      Object.defineProperty(event, 'target', { value: link });
      const handled = editor.view.someProp('handleClick', (handler) =>
        handler(editor.view, 1, event)
      );
      expect(handled).toBe(true);
      expect(open).not.toHaveBeenCalled();

      delete root.dataset.documentLinkNavigation;
      editor.view.someProp('handleClick', (handler) =>
        handler(editor.view, 1, event)
      );
      expect(open).toHaveBeenCalledWith(
        link.href,
        '_blank',
        'noopener,noreferrer'
      );
    } finally {
      open.mockRestore();
      editor.destroy();
      root.remove();
    }
  });

  it('opens a page URL in a new tab when opted in', () => {
    state.openInNewTab = true;
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    try {
      render(<Document href="/otherwc/otherpg" />);
      expect(fireEvent.click(screen.getByText('Jump'))).toBe(false);
      expect(open).toHaveBeenCalledWith(
        new URL('/otherwc/otherpg', window.location.href).href,
        '_blank',
        'noopener,noreferrer'
      );
      expect(state.navigate).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
    }
  });
});
