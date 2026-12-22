import { useState } from 'react';

import { SidebarMenuType } from '@colanode/client/types';
import { SidebarChats } from '@colanode/ui/components/layouts/sidebars/sidebar-chats';
import { SidebarMenu } from '@colanode/ui/components/layouts/sidebars/sidebar-menu';
import { SidebarSettings } from '@colanode/ui/components/layouts/sidebars/sidebar-settings';
import { SidebarSpaces } from '@colanode/ui/components/layouts/sidebars/sidebar-spaces';
import { useApp } from '@colanode/ui/contexts/app';
import { useChatEnabled } from '@colanode/ui/contexts/server';
import { cn } from '@colanode/ui/lib/utils';

export const Sidebar = () => {
  const app = useApp();
  const chatEnabled = useChatEnabled();
  const [selectedMenu, setMenu] = useState<SidebarMenuType>('spaces');
  const menu =
    !chatEnabled && selectedMenu === 'chats' ? 'spaces' : selectedMenu;

  return (
    <div
      className={cn(
        'workspace-sidebar flex h-full min-h-full max-h-full w-full min-w-full flex-row',
        app.type === 'mobile' ? 'bg-background' : 'bg-sidebar'
      )}
    >
      <SidebarMenu value={menu} onChange={setMenu} />
      <div className="min-h-0 grow overflow-auto border-l border-sidebar-border">
        {menu === 'spaces' && <SidebarSpaces />}
        {menu === 'chats' && <SidebarChats />}
        {menu === 'settings' && <SidebarSettings />}
      </div>
    </div>
  );
};
