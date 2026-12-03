import { LocalRecordNode } from '@colanode/client/types';
import { NodeRole, hasNodeRole } from '@colanode/core';
import { Document } from '@colanode/ui/components/documents/document';
import { PageExport } from '@colanode/ui/components/pages/page-export';
import { RecordAttributes } from '@colanode/ui/components/records/record-attributes';
import { RecordDatabase } from '@colanode/ui/components/records/record-database';
import { RecordProvider } from '@colanode/ui/components/records/record-provider';
import { Separator } from '@colanode/ui/components/ui/separator';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

interface RecordContainerProps {
  record: LocalRecordNode;
  role: NodeRole;
}

export const RecordContainer = ({ record, role }: RecordContainerProps) => {
  const workspace = useWorkspace();

  const canEdit =
    !record.publicationId &&
    (record.createdBy === workspace.userId || hasNodeRole(role, 'editor'));
  return (
    <RecordDatabase id={record.databaseId} role={role}>
      <PageExport title={record.name} nodeId={record.id}>
        <RecordProvider record={record} role={role}>
          <RecordAttributes />
        </RecordProvider>
        <Separator className="my-4 w-full" />
        <Document node={record} canEdit={canEdit} autoFocus={false} />
      </PageExport>
    </RecordDatabase>
  );
};
