import { useLiveQuery } from '@tanstack/react-db';

import { collections } from '@colanode/ui/collections';
import {
  AppClassicTheme,
  AppRouteTheme,
} from '@colanode/ui/components/app/app-theme-provider';
import { TabsContentItem } from '@colanode/ui/components/layouts/tabs/tabs-content-item';
import { useTabManager } from '@colanode/ui/contexts/tab-manager';

export const TabsContent = () => {
  const tabManager = useTabManager();
  const tabsQuery = useLiveQuery(
    (q) =>
      q
        .from({ tabs: collections.tabs })
        .orderBy(({ tabs }) => tabs.index, `asc`)
        .select(({ tabs }) => ({
          id: tabs.id,
          lastActiveAt: tabs.lastActiveAt,
        })),
    []
  );

  const tabs = tabsQuery.data;
  const activeTabId = tabs
    ? tabs.toSorted((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt))[0]
        ?.id
    : null;

  const activeRouter = activeTabId
    ? tabManager.getRouter(activeTabId)
    : undefined;

  return (
    <div className="flex-1 overflow-hidden relative">
      {activeRouter ? (
        <AppRouteTheme activeRouter={activeRouter} />
      ) : (
        <AppClassicTheme />
      )}
      {tabs.map((tab, index) => {
        const isActive = activeTabId ? tab.id === activeTabId : index === 0;
        return <TabsContentItem key={tab.id} id={tab.id} isActive={isActive} />;
      })}
    </div>
  );
};
