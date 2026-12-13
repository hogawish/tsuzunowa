import { useRouter } from '@tanstack/react-router';
import type { MouseEvent } from 'react';

import { usePageLinkPreference } from '@colanode/ui/contexts/page-link-preference';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import {
  highlightBlock,
  readBlockHash,
  readLocalDocumentLink,
  revealEditorToggles,
} from '@colanode/ui/lib/block-links';

export const useFollowBlockLink = () => {
  const router = useRouter();
  const workspace = useWorkspace();
  const { openInNewTab } = usePageLinkPreference();
  return (event: MouseEvent<HTMLElement>) => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.altKey ||
      event.shiftKey ||
      !(event.target instanceof Element)
    ) {
      return;
    }
    const anchor = event.target.closest<HTMLAnchorElement>('a[href]');
    if (
      !anchor ||
      !event.currentTarget.contains(anchor) ||
      anchor.hasAttribute('download') ||
      anchor.dataset.routerLink === 'true'
    ) {
      return;
    }
    const link = readLocalDocumentLink(anchor.href, window.location.href);
    if (!link) return;

    event.preventDefault();
    event.stopPropagation();
    if (openInNewTab || event.ctrlKey || event.metaKey) {
      window.open(anchor.href, '_blank', 'noopener,noreferrer');
      return;
    }
    const { workspaceId, documentId, hash, search } = link;
    const { userId } = workspace;
    const inWorkspace = workspaceId === workspace.workspaceId;
    const shared =
      link.shared ||
      (inWorkspace &&
        router.state.location.pathname ===
          `/workspace/${userId}/shared/${documentId}`);
    const current = router.state.location;
    const currentBlock = readBlockHash(
      current.maskedLocation?.hash || current.hash
    );
    if (
      inWorkspace &&
      !search &&
      currentBlock &&
      currentBlock === readBlockHash(hash) &&
      current.pathname ===
        `/workspace/${userId}/${shared ? 'shared/' : ''}${documentId}`
    ) {
      const id = CSS.escape(currentBlock);
      const block = event.currentTarget.querySelector<HTMLElement>(
        `[data-document-block="${id}"], [data-id="${id}"]`
      );
      if (block) {
        revealEditorToggles(block);
        highlightBlock(block);
      }
      return;
    }
    const searchOptions = search
      ? { search: router.options.parseSearch(search) }
      : {};
    const options = {
      ...searchOptions,
      hash,
      resetScroll: !hash,
      hashScrollIntoView: false,
    };

    if (shared) {
      const to = '/$workspaceId/shared/$pageId';
      const params = { workspaceId, pageId: documentId };
      void router.navigate(
        inWorkspace
          ? {
              ...options,
              to: '/workspace/$userId/shared/$pageId',
              params: { userId, pageId: documentId },
              mask: { to, params, hash, ...searchOptions },
            }
          : { ...options, to, params }
      );
    } else {
      const to = '/$workspaceId/$nodeId';
      const params = { workspaceId, nodeId: documentId };
      void router.navigate(
        inWorkspace
          ? {
              ...options,
              to: '/workspace/$userId/$nodeId',
              params: { userId, nodeId: documentId },
              mask: { to, params, hash, ...searchOptions },
            }
          : { ...options, to, params }
      );
    }
  };
};
