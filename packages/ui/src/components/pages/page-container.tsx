import { useEffect, useState } from 'react';

import { LocalPageNode } from '@colanode/client/types';
import { NodeRole, hasNodeRole } from '@colanode/core';
import { Document } from '@colanode/ui/components/documents/document';
import { LockBadge } from '@colanode/ui/components/nodes/lock-badge';
import { PageExport } from '@colanode/ui/components/pages/page-export';
import { Input } from '@colanode/ui/components/ui/input';
import { useContainer } from '@colanode/ui/contexts/container';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useIsMobile } from '@colanode/ui/hooks/use-is-mobile';
import { usePageLock } from '@colanode/ui/hooks/use-page-lock';
import { isNewOwnPage } from '@colanode/ui/lib/new-page';
import { cn } from '@colanode/ui/lib/utils';

interface PageContainerProps {
  page: LocalPageNode;
  role: NodeRole;
}

const PageTitle = ({
  page,
  canEdit,
  locked,
}: {
  page: LocalPageNode;
  canEdit: boolean;
  locked: boolean;
}) => {
  const { collections } = useWorkspace();
  const [draft, setDraft] = useState<string | null>(null);
  const [composing, setComposing] = useState(false);
  // Taken away in the middle of a composition, the text would be cut short.
  const readOnly = !canEdit || (locked && !composing);

  const save = () => {
    setDraft(null);
    if (!canEdit || draft === null) return;
    const name = draft.trim() || 'Untitled';
    if (name === page.name || !collections.nodes.has(page.id)) return;
    collections.nodes.update(page.id, (node) => {
      if (node.type === 'page') node.name = name;
    });
  };

  // Typed before the lock was known of, so it is kept.
  useEffect(() => {
    if (locked && readOnly && draft !== null) save();
  });

  return (
    <Input
      aria-label="Page title"
      value={draft ?? page.name}
      readOnly={readOnly}
      className={cn(
        'page-title h-auto min-w-0 border-none px-1 py-1 font-heading text-2xl leading-normal font-bold shadow-none focus-visible:ring-0 md:text-4xl',
        // Only as wide as the title, to have what follows right behind it.
        locked && 'supports-[field-sizing:content]:w-auto field-sizing-content'
      )}
      onCompositionStart={() => setComposing(true)}
      onCompositionEnd={() => setComposing(false)}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={save}
      onKeyDown={(event) => {
        if (readOnly || event.nativeEvent.isComposing) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          event.currentTarget.blur();
        } else if (event.key === 'Escape') {
          setDraft(null);
        }
      }}
    />
  );
};

export const PageContainer = ({ page, role }: PageContainerProps) => {
  const canEdit = !page.publicationId && hasNodeRole(role, 'editor');
  // A published version is read-only anyway, and nobody could unlock it.
  const locked = !!page.locked && !page.publicationId;
  const setLocked = usePageLock(page);
  const isMobile = useIsMobile();
  const { userId } = useWorkspace();
  // Focus brings the first line into view.
  const { returning } = useContainer();
  return (
    <PageExport title={page.name} nodeId={page.id}>
      <div className="mb-4 flex items-center gap-2">
        <PageTitle
          key={page.id}
          page={page}
          canEdit={canEdit}
          locked={locked}
        />
        {locked && (
          <LockBadge
            item="page"
            hint="This page is locked. Its title, icon and content cannot be changed."
            canUnlock={canEdit}
            onUnlock={() => setLocked(false)}
          >
            This page is locked. Its title, icon and content cannot be changed
            until it is unlocked. Pages and databases inside it are not locked
            with it.
          </LockBadge>
        )}
      </div>
      <Document
        node={page}
        canEdit={canEdit}
        locked={locked}
        autoFocus={
          !locked && !isMobile && !returning && isNewOwnPage(page, userId)
            ? 'start'
            : false
        }
      />
    </PageExport>
  );
};
