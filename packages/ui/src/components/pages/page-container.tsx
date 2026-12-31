import { useEffect, useState } from 'react';

import { LocalPageNode } from '@colanode/client/types';
import { NodeRole, hasNodeRole } from '@colanode/core';
import { mergeText } from '@colanode/crdt';
import { Document } from '@colanode/ui/components/documents/document';
import { LockBadge } from '@colanode/ui/components/nodes/lock-badge';
import { PageExport } from '@colanode/ui/components/pages/page-export';
import { KeptValueMark } from '@colanode/ui/components/records/kept-value-mark';
import { Input } from '@colanode/ui/components/ui/input';
import { useContainer } from '@colanode/ui/contexts/container';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useDraft } from '@colanode/ui/hooks/use-draft';
import { useIsMobile } from '@colanode/ui/hooks/use-is-mobile';
import { useKeptValues } from '@colanode/ui/hooks/use-kept-values';
import { usePageLock } from '@colanode/ui/hooks/use-page-lock';
import { findKeptTitle } from '@colanode/ui/lib/kept-values';
import { isNewOwnPage } from '@colanode/ui/lib/new-page';
import { isOwnInput } from '@colanode/ui/lib/own-input';
import { cn } from '@colanode/ui/lib/utils';

interface PageContainerProps {
  page: LocalPageNode;
  role: NodeRole;
}

const PageTitle = ({
  page,
  canEdit,
  locked,
  hugsText,
}: {
  page: LocalPageNode;
  canEdit: boolean;
  locked: boolean;
  /** Only as wide as the title, to have what follows right behind it. */
  hugsText: boolean;
}) => {
  const { collections } = useWorkspace();
  const [composing, setComposing] = useState(false);
  // Taken away in the middle of a composition, the text would be cut short.
  const readOnly = !canEdit || (locked && !composing);

  const draft = useDraft<string>((text, before) => {
    const name = text.trim() || 'Untitled';
    if (!canEdit || name === before || !collections.nodes.has(page.id)) return;
    collections.nodes.update(page.id, (node) => {
      if (node.type === 'page') node.name = mergeText(node.name, before, name);
    });
  });

  // Typed before the lock was known of, so it is kept.
  useEffect(() => {
    if (locked && readOnly) draft.save();
  });

  return (
    <Input
      aria-label="Page title"
      value={draft.text ?? page.name}
      readOnly={readOnly}
      className={cn(
        'page-title h-auto min-w-0 border-none px-1 py-1 font-heading text-2xl leading-normal font-bold shadow-none focus-visible:ring-0 md:text-4xl',
        hugsText &&
          'supports-[field-sizing:content]:w-auto field-sizing-content'
      )}
      onCompositionStart={() => setComposing(true)}
      onCompositionEnd={() => setComposing(false)}
      onChange={(event) => {
        if (isOwnInput(event)) draft.type(event.target.value, page.name);
      }}
      onBlur={draft.save}
      onKeyDown={(event) => {
        if (readOnly || event.nativeEvent.isComposing) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          event.currentTarget.blur();
        } else if (event.key === 'Escape') {
          draft.drop();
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
  const keptTitle = findKeptTitle(
    useKeptValues(page.id, !page.publicationId),
    page
  );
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
          hugsText={locked || !!keptTitle}
        />
        {keptTitle && (
          <KeptValueMark choice={keptTitle} canEdit={canEdit && !locked} />
        )}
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
