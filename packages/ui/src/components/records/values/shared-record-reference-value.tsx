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
  /** The names seen so far. Null until the first answer. */
  const [names, setNames] = useState<Record<string, string> | null>(null);
  const label = field.type === 'collaborator' ? 'People' : 'Related rows';
  const listed = ids.join();

  useEffect(() => {
    if (!rootId) return;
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
          ) {
            const { choices } = result.output;
            setChoices(choices);
            setNames((known) => ({
              ...known,
              ...Object.fromEntries(choices.map(({ id, name }) => [id, name])),
            }));
          }
        })
        .catch(() => {});
    }, 150);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [
    open,
    listed,
    rootId,
    workspace.userId,
    record.id,
    database.id,
    field.id,
    search,
  ]);

  const shown = names
    ? ids.flatMap((id) =>
        Object.hasOwn(names, id) ? [names[id] || 'Unnamed'] : []
      )
    : [];
  // Somebody or something outside the share. It stays when this is changed.
  const hidden = names ? ids.length - shown.length : 0;
  const text = [...shown, ...(hidden ? [`${hidden} not shown`] : [])];

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setSearch('');
      }}
    >
      <PopoverTrigger asChild>
        <Button
          size="sm"
          variant="ghost"
          aria-label={`${field.name}: ${text.join(', ') || 'Empty'}`}
          className="h-auto min-h-6 w-full justify-start whitespace-normal p-0 text-left font-normal leading-6 hover:bg-transparent"
        >
          {/* Around it, "Empty" is written already. */}
          {text.join(', ')}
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
          {names && choices.length === 0 && (
            <p className="p-1 text-sm text-muted-foreground">Nothing to show</p>
          )}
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
