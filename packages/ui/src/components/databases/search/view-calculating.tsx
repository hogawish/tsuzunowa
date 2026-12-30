import { Hourglass } from 'lucide-react';

import type { RollupFieldAttributes } from '@colanode/core';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useRollupsChanging } from '@colanode/ui/contexts/rollups';
import { useHasServer } from '@colanode/ui/contexts/server';
import { useServerConnection } from '@colanode/ui/hooks/use-server-connection';
import { findRollups } from '@colanode/ui/lib/rollups';

const Notice = () => {
  const isOffline = useServerConnection() === 'disconnected';
  return (
    <p
      role="status"
      className="mt-3 flex items-center gap-2 text-xs text-muted-foreground"
    >
      <Hourglass aria-hidden className="size-3.5 shrink-0" />
      {isOffline
        ? 'This view filters or sorts by results that update when you are online. Rows can move or be missing until then.'
        : 'This view filters or sorts by results that are still being calculated. Rows can move or be missing until then.'}
    </p>
  );
};

const Watch = ({ rollups }: { rollups: RollupFieldAttributes[] }) =>
  useRollupsChanging(rollups) ? <Notice /> : null;

/** Warns when rows can be out of place, as their results are out of date. */
export const ViewCalculating = () => {
  const { fields } = useDatabase();
  const { filters, sorts } = useDatabaseView();
  const hasServer = useHasServer();
  const rollups = findRollups(fields, filters, sorts);
  return hasServer && rollups.length > 0 ? <Watch rollups={rollups} /> : null;
};
