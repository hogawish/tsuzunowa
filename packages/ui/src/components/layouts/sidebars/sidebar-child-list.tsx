import { ChevronsLeft, ChevronsRight } from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';

import type { LocalNode } from '@colanode/client/types';
import { useDragHold } from '@colanode/ui/components/layouts/sidebars/sidebar-drag';
import {
  isSidebarNode,
  SidebarItem,
} from '@colanode/ui/components/layouts/sidebars/sidebar-item';
import { useActiveNodePath } from '@colanode/ui/contexts/active-node-path';
import { useChatEnabled } from '@colanode/ui/contexts/server';

const PAGE_SIZE = 40;
const buttonClass =
  'rounded px-1.5 py-1 hover:bg-sidebar-accent disabled:opacity-40';

interface SidebarChildListProps {
  nodes: readonly LocalNode[];
  siblings?: readonly LocalNode[];
  footer?: ReactNode;
}

const SidebarRow = ({
  current,
  children,
}: {
  current: boolean;
  children: ReactNode;
}) => {
  const ref = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (!current) return;
    // Branches above still fill in after a reload and push the row away.
    const reveal = () =>
      ref.current
        ?.querySelector('.sidebar-row')
        ?.scrollIntoView({ block: 'nearest' });
    reveal();
    const again = setTimeout(reveal, 1000);
    return () => clearTimeout(again);
  }, [current]);
  return <li ref={ref}>{children}</li>;
};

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
  const [requestedPage, setPage] = useState(0);
  // Turn to the part of a long list that holds the open page, once for each
  // page opened, so that the buttons below still work afterwards.
  const { ids, currentId, key } = useActiveNodePath();
  const [shownFor, setShownFor] = useState('');
  if (key !== shownFor) {
    const index = items.findIndex(({ id }) => ids.includes(id));
    if (index >= 0) setPage(Math.floor(index / PAGE_SIZE));
    if (index >= 0 || !key) setShownFor(key);
  }
  const lastPage = Math.max(0, Math.ceil(items.length / PAGE_SIZE) - 1);
  const page = Math.min(requestedPage, lastPage);
  if (page !== requestedPage) setPage(page);

  const start = page * PAGE_SIZE;
  const end = Math.min(start + PAGE_SIZE, items.length);
  const turnBack = useDragHold(() => setPage(page - 1), page > 0);
  const turnOn = useDragHold(() => setPage(page + 1), page < lastPage);

  return (
    <ul className="ml-3 flex min-w-0 flex-col py-px">
      {items.slice(start, end).map((node) => (
        <SidebarRow key={node.id} current={node.id === currentId}>
          <SidebarItem node={node} siblings={siblings} />
        </SidebarRow>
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
            {...turnBack}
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
            {...turnOn}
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
