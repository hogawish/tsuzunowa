import { eq, useLiveQuery } from '@tanstack/react-db';

import { collections } from '@colanode/ui/collections';
import { cn } from '@colanode/ui/lib/utils';

/** What the server's operators want everyone to see. */
export const ServerNotice = ({
  domain,
  sticky,
}: {
  domain?: string;
  /**
   * Keep it in view on screens that scroll as a whole. It must come last in a column that is at
   * least as high as the screen: there it takes room of its own below the content.
   */
  sticky?: boolean;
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
        sticky && 'sticky bottom-0 z-20'
      )}
    >
      {notice.message}
    </p>
  );
};
