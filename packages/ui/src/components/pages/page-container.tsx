import { useState } from 'react';

import { LocalPageNode } from '@colanode/client/types';
import { NodeRole, hasNodeRole } from '@colanode/core';
import { Document } from '@colanode/ui/components/documents/document';
import { PageExport } from '@colanode/ui/components/pages/page-export';
import { Input } from '@colanode/ui/components/ui/input';
import { useContainer } from '@colanode/ui/contexts/container';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useIsMobile } from '@colanode/ui/hooks/use-is-mobile';
import { isNewOwnPage } from '@colanode/ui/lib/new-page';

interface PageContainerProps {
  page: LocalPageNode;
  role: NodeRole;
}

const PageTitle = ({
  page,
  canEdit,
}: {
  page: LocalPageNode;
  canEdit: boolean;
}) => {
  const { collections } = useWorkspace();
  const [draft, setDraft] = useState<string | null>(null);

  const save = () => {
    setDraft(null);
    if (!canEdit || draft === null) return;
    const name = draft.trim() || 'Untitled';
    if (name === page.name || !collections.nodes.has(page.id)) return;
    collections.nodes.update(page.id, (node) => {
      if (node.type === 'page') node.name = name;
    });
  };

  return (
    <Input
      aria-label="Page title"
      value={draft ?? page.name}
      readOnly={!canEdit}
      className="page-title mb-4 h-auto min-w-0 border-none px-1 py-1 font-heading text-2xl leading-normal font-bold shadow-none focus-visible:ring-0 md:text-4xl"
      onChange={(event) => setDraft(event.target.value)}
      onBlur={save}
      onKeyDown={(event) => {
        if (!canEdit || event.nativeEvent.isComposing) return;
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
  const isMobile = useIsMobile();
  const { userId } = useWorkspace();
  // Focus brings the first line into view.
  const { returning } = useContainer();
  return (
    <PageExport title={page.name} nodeId={page.id}>
      <PageTitle key={page.id} page={page} canEdit={canEdit} />
      <Document
        node={page}
        canEdit={canEdit}
        autoFocus={
          !isMobile && !returning && isNewOwnPage(page, userId)
            ? 'start'
            : false
        }
      />
    </PageExport>
  );
};
