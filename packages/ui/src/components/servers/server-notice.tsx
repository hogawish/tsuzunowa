import { eq, useLiveQuery } from '@tanstack/react-db';

import { collections } from '@colanode/ui/collections';
import { cn } from '@colanode/ui/lib/utils';

/** What the server's operators want everyone to see. */
export const ServerNotice = ({
  domain,
  floating,
}: {
  domain?: string;
  /** Keep it in view on screens that scroll as a whole. */
  floating?: boolean;
}) => {
  const notice = useLiveQuery(
    (q) => {
      if (!domain) return;
      return q
        .from({ servers: collections.servers })
        .where(({ servers }) => eq(servers.domain, domain))
        .select(({ servers }) => ({
          message: servers.attributes.notice?.message,
          tone: servers.attributes.notice?.tone,
        }))
        .findOne();
    },
    [domain]
  ).data;
  if (!notice?.message) return null;
  return (
    <p
      role="note"
      aria-label="Server notice"
      className={cn(
        'w-full shrink-0 px-4 py-1 text-center text-sm font-medium break-words',
        notice.tone === 'warning'
          ? 'bg-orange-700 text-white'
          : 'border-t bg-secondary text-secondary-foreground',
        floating && 'fixed inset-x-0 bottom-0 z-20'
      )}
    >
      {notice.message}
    </p>
  );
};
