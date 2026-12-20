import { ChevronsLeft, ChevronsRight } from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useState } from 'react';

import type { LocalNode } from '@colanode/client/types';
import {
  isSidebarNode,
  SidebarItem,
} from '@colanode/ui/components/layouts/sidebars/sidebar-item';
import { useChatEnabled } from '@colanode/ui/contexts/server';

const PAGE_SIZE = 40;
const buttonClass =
  'rounded px-1.5 py-1 hover:bg-sidebar-accent disabled:opacity-40';

interface SidebarChildListProps {
  nodes: readonly LocalNode[];
  siblings?: readonly LocalNode[];
  footer?: ReactNode;
}

export const SidebarChildList = ({
  nodes,
  siblings = nodes,
  footer,
}: SidebarChildListProps) => {
  const chatEnabled = useChatEnabled();
  const items = useMemo(
    () =>
      nodes.filter(
        (node) =>
          isSidebarNode(node) &&
          (chatEnabled || (node.type !== 'channel' && node.type !== 'chat'))
      ),
    [chatEnabled, nodes]
  );
  const shown = items.length > 0;
  useEffect(() => {
    if (shown) window.colanode?.markRenderStage?.('sidebar-children-shown');
  }, [shown]);

  const [requestedPage, setPage] = useState(0);
  const lastPage = Math.max(0, Math.ceil(items.length / PAGE_SIZE) - 1);
  const page = Math.min(requestedPage, lastPage);
  if (page !== requestedPage) setPage(page);

  const start = page * PAGE_SIZE;
  const end = Math.min(start + PAGE_SIZE, items.length);

  return (
    <ul className="ml-3 flex min-w-0 flex-col gap-0.5 py-0.5">
      {items.slice(start, end).map((node) => (
        <li key={node.id}>
          <SidebarItem node={node} siblings={siblings} />
        </li>
      ))}
      {lastPage > 0 && (
        <li className="flex flex-wrap items-center justify-between gap-1 px-2 text-xs text-muted-foreground">
          <button
            type="button"
            className={buttonClass}
            aria-label="First items"
            disabled={page === 0}
            onClick={() => setPage(0)}
          >
            <ChevronsLeft className="size-4" aria-hidden />
          </button>
          <button
            type="button"
            className={buttonClass}
            disabled={page === 0}
            onClick={() => setPage(page - 1)}
          >
            Previous items
          </button>
          <span aria-live="polite">
            {start + 1}–{end} of {items.length}
          </span>
          <button
            type="button"
            className={buttonClass}
            disabled={page === lastPage}
            onClick={() => setPage(page + 1)}
          >
            Next items
          </button>
          <button
            type="button"
            className={buttonClass}
            aria-label="Last items"
            disabled={page === lastPage}
            onClick={() => setPage(lastPage)}
          >
            <ChevronsRight className="size-4" aria-hidden />
          </button>
        </li>
      )}
      {footer}
    </ul>
  );
};
