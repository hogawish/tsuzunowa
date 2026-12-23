import { eq, useLiveQuery as useLiveQueryTanstack } from '@tanstack/react-db';
import { CircleAlert, CircleDashed } from 'lucide-react';

import {
  CollaboratorFieldAttributes,
  DatabaseViewFilterAttributes,
} from '@colanode/core';
import { Avatar } from '@colanode/ui/components/avatars/avatar';
import { BoardViewColumn } from '@colanode/ui/components/databases/boards/board-view-column';
import { DatabaseExportStatus } from '@colanode/ui/components/databases/database-export-status';
import { RecordCount } from '@colanode/ui/components/databases/record-count';
import { BoardViewContext } from '@colanode/ui/contexts/board-view';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useRecordCounts } from '@colanode/ui/hooks/use-record-counts';

interface BoardViewColumnsCollaboratorProps {
  field: CollaboratorFieldAttributes;
}

export const BoardViewColumnsCollaborator = ({
  field,
}: BoardViewColumnsCollaboratorProps) => {
  const view = useDatabaseView();

  const collaboratorCountQuery = useRecordCounts(field, view.filters);

  if (collaboratorCountQuery.isPending || collaboratorCountQuery.isError) {
    return <DatabaseExportStatus query={collaboratorCountQuery} />;
  }

  const collaborators = collaboratorCountQuery.data?.values ?? [];
  const noValueFilter: DatabaseViewFilterAttributes = {
    id: '1',
    type: 'field',
    fieldId: field.id,
    operator: 'is_empty',
  };
  const noValueCount = collaboratorCountQuery.data?.noValueCount ?? 0;

  return (
    <>
      <DatabaseExportStatus query={collaboratorCountQuery} />
      {collaborators.map((collaborator) => {
        const filter: DatabaseViewFilterAttributes = {
          id: '1',
          type: 'field',
          fieldId: field.id,
          operator: 'is_in',
          value: [collaborator.value],
        };

        return (
          <BoardViewContext.Provider
            key={collaborator.value}
            value={{
              field,
              filter,
              columnValue: collaborator.value,
              header: (
                <BoardViewColumnCollaboratorHeader
                  field={field}
                  collaborator={collaborator.value}
                  count={collaborator.count}
                />
              ),
            }}
          >
            <BoardViewColumn />
          </BoardViewContext.Provider>
        );
      })}
      <BoardViewContext.Provider
        value={{
          field,
          filter: noValueFilter,
          columnValue: null,
          header: (
            <BoardViewColumnCollaboratorHeader
              field={field}
              collaborator={null}
              count={noValueCount}
            />
          ),
        }}
      >
        <BoardViewColumn />
      </BoardViewContext.Provider>
    </>
  );
};

interface BoardViewColumnCollaboratorHeaderProps {
  field: CollaboratorFieldAttributes;
  collaborator: string | null;
  count: number;
}

const BoardViewColumnCollaboratorHeader = ({
  field,
  collaborator,
  count,
}: BoardViewColumnCollaboratorHeaderProps) => {
  const workspace = useWorkspace();

  const userQuery = useLiveQueryTanstack((q) =>
    q
      .from({ users: workspace.collections.users })
      .where(({ users }) => eq(users.id, collaborator))
      .select(({ users }) => ({
        id: users.id,
        name: users.name,
        avatar: users.avatar,
      }))
      .findOne()
  );

  if (!collaborator) {
    return (
      <div className="flex flex-row gap-2 items-center">
        <CircleDashed className="size-5" />
        <p className="text-muted-foreground">No {field.name}</p>
        <p className="text-muted-foreground text-sm ml-1">
          <RecordCount count={count} />
        </p>
      </div>
    );
  }

  if (userQuery.isLoading || userQuery.isError)
    return <DatabaseExportStatus query={userQuery} />;
  const user = userQuery.data;
  if (!user) {
    return (
      <div className="flex flex-row gap-2 items-center">
        <CircleAlert className="size-5" />
        <p className="text-muted-foreground">Unknown</p>
        <p className="text-muted-foreground text-sm ml-1">
          <RecordCount count={count} />
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-row gap-2 items-center">
      <Avatar
        id={user.id}
        name={user.name}
        avatar={user.avatar}
        className="size-5"
      />
      <p>{user.name}</p>
      <p className="text-muted-foreground text-sm ml-1">
        <RecordCount count={count} />
      </p>
    </div>
  );
};
