import { createContext, PropsWithChildren, useContext } from 'react';

import { useApp } from '@colanode/ui/contexts/app';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useMetadata } from '@colanode/ui/hooks/use-metadata';

const PageLinkPreferenceContext = createContext<{
  openInNewTab: boolean;
  setOpenInNewTab: (value: boolean) => void;
}>({ openInNewTab: false, setOpenInNewTab: () => {} });

export const PageLinkPreferenceProvider = ({ children }: PropsWithChildren) => {
  const { type } = useApp();
  const { accountId } = useWorkspace();
  const [openInNewTab, setOpenInNewTab] = useMetadata<boolean>(
    type === 'web' ? accountId : undefined,
    'navigation.openPageLinksInNewTab'
  );
  return (
    <PageLinkPreferenceContext.Provider
      value={{ openInNewTab: openInNewTab === true, setOpenInNewTab }}
    >
      {children}
    </PageLinkPreferenceContext.Provider>
  );
};

export const usePageLinkPreference = () =>
  useContext(PageLinkPreferenceContext);
