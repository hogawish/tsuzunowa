import { LocalDatabaseNode } from '@colanode/client/types';
import { NodeRole } from '@colanode/core';
import { Database } from '@colanode/ui/components/databases/database';
import { DatabaseNotionSync } from '@colanode/ui/components/databases/database-notion-sync';
import { DatabaseViews } from '@colanode/ui/components/databases/database-views';
import { PageExport } from '@colanode/ui/components/pages/page-export';
import { useHasServer } from '@colanode/ui/contexts/server';

interface DatabaseContainerProps {
  database: LocalDatabaseNode;
  role: NodeRole;
}

export const DatabaseContainer = ({
  database,
  role,
}: DatabaseContainerProps) => {
  const hasServer = useHasServer();
  return (
    <Database database={database} role={role}>
      {hasServer && <DatabaseNotionSync />}
      <PageExport title={database.name} nodeId={database.id}>
        <DatabaseViews />
      </PageExport>
    </Database>
  );
};
