import {
  createContext,
  type PropsWithChildren,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';

import type { LocalNode } from '@colanode/client/types';

interface ActiveNodePath {
  /** The Space first, then each page down to the deepest one listed. */
  ids: readonly string[];
  /** The row of the sidebar that stands for the open page. */
  currentId: string | undefined;
  /** Changes when another page is opened, or the open one is moved. */
  key: string;
}

const none: ActiveNodePath = { ids: [], currentId: undefined, key: '' };

const ActiveNodePathContext = createContext(none);
const PublishNodePathContext = createContext<(key: string) => void>(() => {});

export const ActiveNodePathProvider = ({ children }: PropsWithChildren) => {
  const [key, setKey] = useState('');
  const path = useMemo(() => {
    if (!key) return none;
    const ids = key.split('/');
    return { ids, currentId: ids.at(-1), key };
  }, [key]);
  return (
    <PublishNodePathContext.Provider value={setKey}>
      <ActiveNodePathContext.Provider value={path}>
        {children}
      </ActiveNodePathContext.Provider>
    </PublishNodePathContext.Provider>
  );
};

/**
 * Tells the sidebar where the open page sits. The sidebar does not list the
 * rows of a database or the files of a folder, so these stand for them.
 */
export const usePublishNodePath = (
  breadcrumb: readonly LocalNode[],
  enabled: boolean
) => {
  const publish = useContext(PublishNodePathContext);
  const end = breadcrumb.findIndex(
    ({ type }, index) =>
      type === 'database' ||
      (type === 'folder' && breadcrumb[index + 1]?.type === 'file')
  );
  const key = (end < 0 ? breadcrumb : breadcrumb.slice(0, end + 1))
    .map(({ id }) => id)
    .join('/');
  useEffect(() => {
    if (!enabled) return;
    publish(key);
    return () => publish('');
  }, [publish, enabled, key]);
};

export const useActiveNodePath = () => useContext(ActiveNodePathContext);

/** Whether a branch of the sidebar is open. It opens to show the open page. */
export const useBranchOpen = (id: string, initial: boolean) => {
  const { ids, currentId, key } = useActiveNodePath();
  const [open, setOpen] = useState(initial);
  const leadsToCurrent = currentId !== id && ids.includes(id);
  useEffect(() => {
    if (leadsToCurrent) setOpen(true);
  }, [leadsToCurrent, key]);
  return [open, setOpen] as const;
};
