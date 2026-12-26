import type { ReactNode } from 'react';

import { SharedRecordDialog } from '@colanode/ui/components/databases/shared-record-dialog';
import { Link } from '@colanode/ui/components/ui/link';
import { useDatabase } from '@colanode/ui/contexts/database';
import { overThisPage } from '@colanode/ui/lib/node-modal';

export const DatabaseRecordLink = ({
  recordId,
  children,
  className,
  full = false,
}: {
  recordId: string;
  children: ReactNode;
  className?: string;
  full?: boolean;
}) => {
  const database = useDatabase();
  if (database.shared)
    return (
      <SharedRecordDialog
        recordId={recordId}
        className={className ?? 'block w-full text-left'}
      >
        {children}
      </SharedRecordDialog>
    );
  return full ? (
    <Link
      from="/workspace/$userId"
      to="$nodeId"
      params={{ nodeId: recordId }}
      className={className}
    >
      {children}
    </Link>
  ) : (
    <Link
      from="/workspace/$userId/$nodeId"
      to="modal/$modalNodeId"
      params={{ modalNodeId: recordId }}
      state={overThisPage}
      className={className}
      draggable={false}
    >
      {children}
    </Link>
  );
};
