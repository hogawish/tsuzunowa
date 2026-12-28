import { eq, useLiveQuery } from '@tanstack/react-db';

import { collections } from '@colanode/ui/collections';
import { cn } from '@colanode/ui/lib/utils';

/** Tells somebody whose address the server does not accept what to do. */
export const ServerRefusal = ({
  domain,
  sticky,
}: {
  domain?: string;
  /** See `ServerNotice`. */
  sticky?: boolean;
}) => {
  const state = useLiveQuery(
    (q) => {
      if (!domain) return;
      return q
        .from({ servers: collections.servers })
        .where(({ servers }) => eq(servers.domain, domain))
        .select(({ servers }) => ({ state: servers.state }))
        .findOne();
    },
    [domain]
  ).data?.state;
  if (!state?.refused) return null;
  const { address } = state.refused;
  return (
    <p
      role="alert"
      className={cn(
        'w-full shrink-0 bg-orange-700 px-4 py-1 text-center text-sm font-medium break-words text-white',
        sticky && 'sticky bottom-0 z-20'
      )}
    >
      This server cannot be used from here. Give your administrator your IP
      address{address && <>, {address}</>}. What you write stays on this device
      and is sent when you are back.
    </p>
  );
};
