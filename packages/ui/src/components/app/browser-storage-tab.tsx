import { TabItem } from '@colanode/ui/components/layouts/tabs/tab-item';
import { useStorageTitle } from '@colanode/ui/hooks/use-storage-title';
import { defaultIcons } from '@colanode/ui/lib/assets';

export const BrowserStorageTab = () => (
  <TabItem
    id="storage"
    avatar={defaultIcons.settings}
    name={useStorageTitle()}
  />
);
