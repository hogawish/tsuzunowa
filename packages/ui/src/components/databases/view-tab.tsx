import { useState } from 'react';

import { LocalDatabaseViewNode } from '@colanode/client/types';
import { getDatabaseViewLayout } from '@colanode/core';
import { ViewIcon } from '@colanode/ui/components/databases/view-icon';
import { ViewTabMenu } from '@colanode/ui/components/databases/view-tab-menu';
import { useDatabase } from '@colanode/ui/contexts/database';
import { cn } from '@colanode/ui/lib/utils';

interface ViewTabProps {
  view: LocalDatabaseViewNode;
  isActive: boolean;
  onClick: () => void;
}

export const ViewTab = ({ view, isActive, onClick }: ViewTabProps) => {
  const database = useDatabase();
  const [openMenu, setOpenMenu] = useState(false);
  const hasMenu = isActive && database.canEdit && !database.isLocked;

  return (
    <div
      role="presentation"
      className={cn(
        'database-view-tab inline-flex shrink-0 cursor-pointer flex-row items-center gap-1 border-b-2 p-1 pl-0 text-sm whitespace-nowrap',
        isActive
          ? 'database-view-tab-current border-border'
          : 'border-transparent'
      )}
      onClick={() => onClick()}
      onKeyDown={() => onClick()}
      onContextMenu={(event) => {
        if (!hasMenu) return;
        event.preventDefault();
        setOpenMenu(true);
      }}
    >
      <ViewIcon
        id={view.id}
        name={view.name}
        avatar={view.avatar}
        layout={getDatabaseViewLayout(view)}
        className="size-4"
      />
      {view.name}
      {hasMenu && (
        <ViewTabMenu view={view} open={openMenu} onOpenChange={setOpenMenu} />
      )}
    </div>
  );
};
