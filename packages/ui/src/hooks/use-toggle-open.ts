import { useCallback, useState } from 'react';

import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useMetadata } from '@colanode/ui/hooks/use-metadata';

export const useToggleOpen = (id: unknown) => {
  const { userId } = useWorkspace();
  const key = typeof id === 'string' && id ? `toggle-open.${id}` : undefined;
  const [savedOpen, setSavedOpen] = useMetadata<boolean>(userId, key);
  const [temporaryOpen, setTemporaryOpen] = useState(true);

  const setOpen = useCallback(
    (open: boolean) => {
      if (userId && key) {
        // Open is the default. Only collapsed toggles need a metadata entry.
        setSavedOpen(open ? undefined : false);
      } else {
        setTemporaryOpen(open);
      }
    },
    [key, setSavedOpen, userId]
  );

  return [savedOpen ?? temporaryOpen, setOpen] as const;
};
