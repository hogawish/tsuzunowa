import { eq, inArray, useLiveQuery } from '@tanstack/react-db';
import { X } from 'lucide-react';
import { Fragment, useMemo, useState } from 'react';

import { LocalRecordNode } from '@colanode/client/types';
import { RelationFieldAttributes, StringArrayFieldValue } from '@colanode/core';
import { Avatar } from '@colanode/ui/components/avatars/avatar';
import { RecordSearch } from '@colanode/ui/components/records/record-search';
import { Badge } from '@colanode/ui/components/ui/badge';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@colanode/ui/components/ui/popover';
import { Separator } from '@colanode/ui/components/ui/separator';
import { useArchives } from '@colanode/ui/contexts/archives';
import { useRecord } from '@colanode/ui/contexts/record';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useFilesAhead } from '@colanode/ui/hooks/use-files-ahead';
import { useIsArchived } from '@colanode/ui/hooks/use-is-archived';
import { useRecordField } from '@colanode/ui/hooks/use-record-field';
import { cn } from '@colanode/ui/lib/utils';

interface RecordRelationValueProps {
  field: RelationFieldAttributes;
  readOnly?: boolean;
  wrap?: boolean;
}

/** A row that is not here may be archived. Its name still has to show. */
const ArchivedRelation = ({ userId, id }: { userId: string; id: string }) => {
  useFilesAhead(userId, 'node', id);
  return null;
};

const RelationBadge = ({
  record,
  archived,
  wrap,
}: {
  record: LocalRecordNode;
  archived?: boolean;
  wrap?: boolean;
}) => {
  const name = record.name ?? 'Unnamed';
  return (
    <div
      className={cn(
        'flex min-w-0 flex-row gap-1',
        wrap ? 'items-start' : 'items-center'
      )}
    >
      <Avatar id={record.id} name={name} avatar={record.avatar} size="small" />
      <p
        className={cn(
          'w-full text-sm',
          wrap ? 'min-w-0 wrap-anywhere' : 'line-clamp-1'
        )}
      >
        {name}
        {archived && <span className="text-muted-foreground"> (archived)</span>}
      </p>
    </div>
  );
};

export const RecordRelationValue = ({
  field,
  readOnly,
  wrap,
}: RecordRelationValueProps) => {
  const workspace = useWorkspace();
  const record = useRecord();
  const { value, setValue, clearValue } = useRecordField<StringArrayFieldValue>(
    {
      field,
    }
  );

  const [open, setOpen] = useState(false);

  const relationIds = useMemo(() => value?.value ?? [], [value]);
  const relationsQuery = useLiveQuery(
    (q) => {
      if (relationIds.length === 0 || !field.databaseId) {
        return q
          .from({ nodes: workspace.collections.nodes })
          .where(({ nodes }) => eq(nodes.id, '')); // Return empty result
      }

      return q
        .from({ nodes: workspace.collections.nodes })
        .where(({ nodes }) => inArray(nodes.id, relationIds));
    },
    [workspace.userId, field.databaseId, relationIds]
  );

  const relations = relationsQuery.data.map((node) => node as LocalRecordNode);
  const archives = useArchives();
  const known = new Set(relations.map(({ id }) => id));
  const missing =
    archives.size > 0 && !relationsQuery.isLoading
      ? relationIds.filter((id) => !known.has(id))
      : [];
  // All of them are rows of the one database.
  const isArchived = useIsArchived(
    relations.length > 0 ? field.databaseId : null
  );
  if (!field.databaseId) {
    return null;
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <div className="flex h-full w-full cursor-pointer flex-wrap gap-1 p-0 overflow-hidden">
          {missing.map((id) => (
            <ArchivedRelation key={id} userId={workspace.userId} id={id} />
          ))}
          {relations.slice(0, 1).map((relation) => (
            <RelationBadge
              key={relation.id}
              record={relation}
              archived={isArchived}
              wrap={wrap}
            />
          ))}
          {relations.length === 0 && ' '}
          {relations.length > 1 && (
            <Badge
              variant="outline"
              className="ml-2 text-xs px-1 text-muted-foreground"
            >
              +{relations.length - 1}
            </Badge>
          )}
        </div>
      </PopoverTrigger>
      <PopoverContent className="w-80 p-1">
        <div className="flex flex-col flex-wrap gap-2 p-2">
          {relations.length > 0 ? (
            <Fragment>
              {relations.map((relation) => (
                <div
                  key={relation.id}
                  className="flex w-full flex-row items-center gap-2"
                >
                  <RelationBadge record={relation} archived={isArchived} />
                  {record.canEdit && !readOnly && (
                    <X
                      className="size-4 cursor-pointer"
                      onClick={() => {
                        if (!record.canEdit || readOnly) return;

                        const newRelations = relationIds.filter(
                          (id) => id !== relation.id
                        );

                        if (newRelations.length === 0) {
                          clearValue();
                        } else {
                          setValue({
                            type: 'string_array',
                            value: newRelations,
                          });
                        }
                      }}
                    />
                  )}
                </div>
              ))}
              <Separator className="w-full my-2" />
            </Fragment>
          ) : (
            <p className="text-sm text-muted-foreground">No relations</p>
          )}
        </div>
        {record.canEdit && !readOnly && (
          <RecordSearch
            databaseId={field.databaseId}
            exclude={relationIds}
            onSelect={(selectedRecord) => {
              if (!record.canEdit || readOnly) return;

              const newRelations = relationIds.includes(selectedRecord.id)
                ? relationIds.filter((id) => id !== selectedRecord.id)
                : [...relationIds, selectedRecord.id];

              if (newRelations.length === 0) {
                clearValue();
              } else {
                setValue({
                  type: 'string_array',
                  value: newRelations,
                });
              }

              setOpen(false);
            }}
          />
        )}
      </PopoverContent>
    </Popover>
  );
};
