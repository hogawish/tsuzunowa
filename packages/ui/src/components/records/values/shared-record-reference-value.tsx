import { useEffect, useState } from 'react';

import type {
  CollaboratorFieldAttributes,
  RelationFieldAttributes,
} from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import { Input } from '@colanode/ui/components/ui/input';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@colanode/ui/components/ui/popover';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useRecord } from '@colanode/ui/contexts/record';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useRecordList } from '@colanode/ui/hooks/use-record-list';

export const SharedRecordReferenceValue = ({
  field,
  readOnly,
}: {
  field: CollaboratorFieldAttributes | RelationFieldAttributes;
  readOnly?: boolean;
}) => {
  const workspace = useWorkspace();
  const database = useDatabase();
  const record = useRecord();
  const rootId = database.partialShare?.rootId;
  const canEdit = record.canEdit && !readOnly;
  const { ids, setListed } = useRecordList(field);
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [choices, setChoices] = useState<{ id: string; name: string }[]>([]);
  const label = field.type === 'collaborator' ? 'People' : 'Related rows';

  useEffect(() => {
    setChoices([]);
    if (!open || !rootId) return;
    let active = true;
    const timer = window.setTimeout(() => {
      void window.colanode
        .executeMutation({
          type: 'page.share',
          action: 'shared-record-choices',
          userId: workspace.userId,
          pageId: record.id,
          rootId,
          databaseId: database.id,
          fieldId: field.id,
          search,
        })
        .then((result) => {
          if (
            active &&
            result.success &&
            result.output.action === 'shared-record-choices'
          )
            setChoices(result.output.choices);
        })
        .catch(() => {});
    }, 150);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [
    open,
    rootId,
    workspace.userId,
    record.id,
    database.id,
    field.id,
    search,
  ]);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button size="sm" variant="ghost">
          {label}
        </Button>
      </PopoverTrigger>
      <PopoverContent className="space-y-2 p-2">
        {canEdit && (
          <Input
            aria-label={`Search ${label.toLowerCase()}`}
            maxLength={100}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        )}
        <div className="max-h-60 overflow-auto">
          {choices
            .filter(({ id }) => canEdit || ids.includes(id))
            .map(({ id, name }) =>
              canEdit ? (
                <label key={id} className="flex items-center gap-2 p-1 text-sm">
                  <input
                    type="checkbox"
                    checked={ids.includes(id)}
                    onChange={(event) => setListed(id, event.target.checked)}
                  />
                  {name || 'Unnamed'}
                </label>
              ) : (
                <p key={id} className="p-1 text-sm">
                  {name || 'Unnamed'}
                </p>
              )
            )}
        </div>
      </PopoverContent>
    </Popover>
  );
};
