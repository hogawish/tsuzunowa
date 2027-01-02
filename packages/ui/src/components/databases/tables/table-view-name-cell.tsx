import isHotkey from 'is-hotkey';
import { SquareArrowOutUpRight } from 'lucide-react';
import React from 'react';

import { RecordNode } from '@colanode/core';
import { mergeText } from '@colanode/crdt';
import { SharedRecordDialog } from '@colanode/ui/components/databases/shared-record-dialog';
import { RecordGrowingText } from '@colanode/ui/components/records/values/record-growing-text';
import { Link } from '@colanode/ui/components/ui/link';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useRecord } from '@colanode/ui/contexts/record';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useDraft } from '@colanode/ui/hooks/use-draft';
import { isInputMethodKey } from '@colanode/ui/lib/ime';
import { overThisPage } from '@colanode/ui/lib/node-modal';
import { isOwnInput } from '@colanode/ui/lib/own-input';
import { cn } from '@colanode/ui/lib/utils';

type NameBox = HTMLInputElement | HTMLTextAreaElement;

interface NameEditorProps {
  inputRef: React.RefObject<NameBox | null>;
  name: string;
  wrap?: boolean;
  /** Gets the name the person began with too. */
  onSave: (value: string, before: string) => void;
  onClose: () => void;
}

const NameEditor = ({
  inputRef,
  name,
  wrap,
  onSave,
  onClose,
}: NameEditorProps) => {
  const draft = useDraft(onSave);
  const value = draft.text ?? name;

  React.useEffect(() => {
    inputRef.current?.focus();
  }, [inputRef]);

  const handleBlur = (event: React.FocusEvent<NameBox>) => {
    // Text still being converted is written to the box just before it is left,
    // too late for the state.
    const last = event.currentTarget.value;
    if (last !== value) draft.type(last, name);
    draft.save();
    onClose();
  };

  // Enter leaves the box, which saves the name. The row takes care of it.
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (isInputMethodKey(e.nativeEvent)) return;

    if (isHotkey('esc', e)) {
      e.preventDefault();
      draft.drop();
      onClose();
    }
  };

  if (wrap)
    return (
      <RecordGrowingText
        ref={inputRef as React.RefObject<HTMLTextAreaElement | null>}
        value={value}
        onChange={(e) => {
          if (isOwnInput(e))
            draft.type(e.target.value.replace(/[\r\n]+/g, ''), name);
        }}
        onBlur={handleBlur}
        onKeyDown={handleKeyDown}
        className="h-full w-full p-1 pr-20"
      />
    );

  return (
    <input
      ref={inputRef as React.RefObject<HTMLInputElement | null>}
      value={value}
      onChange={(e) => {
        if (isOwnInput(e)) draft.type(e.target.value, name);
      }}
      onBlur={handleBlur}
      onKeyDown={handleKeyDown}
      className="flex h-full w-full cursor-text flex-row items-center gap-1 p-1 pr-20 text-sm"
    />
  );
};

interface TableViewNameCellProps {
  record: RecordNode;
}

export const TableViewNameCell = ({ record }: TableViewNameCellProps) => {
  const workspace = useWorkspace();
  const { namingRowId, endNaming, wrapCells } = useDatabaseView();
  const input = React.useRef<NameBox>(null);
  const [isEditing, setIsEditing] = React.useState(namingRowId === record.id);
  const stopEditing = () => {
    setIsEditing(false);
    if (namingRowId === record.id) endNaming?.();
  };

  const shared = !!useDatabase().shared;
  const canEdit = useRecord().canEdit;
  const hasName = record.name && record.name.length > 0;

  const handleSave = (value: string, before: string) => {
    const nodes = workspace.collections.nodes;
    if (value === before || !nodes.has(record.id)) return;

    nodes.update(record.id, (draft) => {
      if (draft.type !== 'record') {
        return;
      }
      draft.name = mergeText(draft.name ?? '', before, value);
    });
  };

  const labelClass = cn(
    'database-table-name-label',
    wrapCells ? 'min-w-0 break-words whitespace-pre-wrap' : 'truncate'
  );

  if (shared)
    return (
      <SharedRecordDialog
        recordId={record.id}
        className="flex h-full w-full items-center gap-1 p-1 text-left text-sm hover:bg-accent"
      >
        {hasName ? (
          <span className={labelClass}>{record.name}</span>
        ) : (
          <span className="text-muted-foreground">Unnamed</span>
        )}
        <SquareArrowOutUpRight className="ml-auto size-4 shrink-0 text-muted-foreground" />
      </SharedRecordDialog>
    );

  return (
    <div className="group relative flex h-full w-full items-center">
      {isEditing && canEdit ? (
        <NameEditor
          inputRef={input}
          name={record.name ?? ''}
          wrap={wrapCells}
          onSave={handleSave}
          onClose={stopEditing}
        />
      ) : (
        <div
          data-edit-name
          onClick={() => canEdit && setIsEditing(true)}
          className={cn(
            'flex h-full w-full cursor-pointer flex-row gap-1 p-1 text-sm',
            // Leaves the room beside the text that the button covers.
            wrapCells ? 'items-start pr-20 leading-6' : 'items-center'
          )}
        >
          {hasName ? (
            <span className={labelClass}>{record.name}</span>
          ) : (
            <span className="text-muted-foreground">Unnamed</span>
          )}
        </div>
      )}
      <Link
        from="/workspace/$userId/$nodeId"
        to="modal/$modalNodeId"
        params={{ modalNodeId: record.id }}
        state={overThisPage}
        // Keep typing until the click, which saves the name and then opens.
        onMouseDown={(event) => isEditing && event.preventDefault()}
        onClick={() => input.current?.blur()}
        className={cn(
          'database-table-open absolute right-2 flex h-6 cursor-pointer flex-row items-center gap-1 rounded-md border bg-background p-1 text-sm text-muted-foreground hover:bg-accent group-hover:opacity-100',
          wrapCells && 'top-1',
          !isEditing && 'opacity-0'
        )}
      >
        <SquareArrowOutUpRight className="mr-1 size-4" /> <p>Open</p>
      </Link>
    </div>
  );
};
