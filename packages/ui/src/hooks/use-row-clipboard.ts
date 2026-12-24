import { type RefObject, useEffect, useRef } from 'react';
import { toast } from 'sonner';

import type { NodeDuplicateReport } from '@colanode/client/mutations';
import type { LocalRecordNode } from '@colanode/client/types';
import { generateId, IdType } from '@colanode/core';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useDatabaseViews } from '@colanode/ui/contexts/database-views';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { describeCopies, requestCopy } from '@colanode/ui/lib/duplicate-node';
import {
  hasSelectedText,
  isTextTarget,
  MAX_PASTED_NODES,
  nodeAnchor,
  nodeText,
  type NodeClipboard,
  readNodeClipboard,
  writeNodeClipboard,
} from '@colanode/ui/lib/node-clipboard';

// A page can show several tables. The keys belong to the one last clicked.
let activeTable: RefObject<HTMLElement | null> | null = null;
// Leaning on the keys, or pasting in two tables at once, makes one set of rows.
let pasting = false;

/**
 * Ctrl+C copies the rows that are selected in a table and Ctrl+V adds copies
 * of them to the table in use. Text, fields and cells being edited keep the
 * keys for themselves.
 */
export const useRowClipboard = (
  table: RefObject<HTMLElement | null>,
  selected: LocalRecordNode[]
) => {
  const workspace = useWorkspace();
  const database = useDatabase();
  const view = useDatabaseView();
  const { inline } = useDatabaseViews();

  const showInView = (recordIds: string[]) => {
    // A view that shows chosen rows only would leave the new rows out.
    if (!view.recordIds) return;
    const transaction = workspace.collections.nodes.update(view.id, (draft) => {
      if (draft.type === 'database_view' && draft.recordIds)
        draft.recordIds = [...draft.recordIds, ...recordIds];
    });
    void transaction.isPersisted.promise.catch(() => {
      toast.error('Could not add the new records to the chosen rows.');
    });
  };

  const undo = async (recordIds: string[]) => {
    let failed = 0;
    for (const nodeId of recordIds) {
      const result = await window.colanode
        .executeMutation({
          type: 'node.delete',
          userId: workspace.userId,
          nodeId,
        })
        .catch(() => null);
      if (!result?.success) failed++;
    }
    if (failed > 0) toast.error(`${failed} row(s) could not be removed.`);
    else toast.success('Removed the pasted rows');
  };

  const paste = async (clipboard: NodeClipboard) => {
    const rows = clipboard.nodes;
    pasting = true;
    const toastId = toast.loading('Duplicating…');
    const reports: NodeDuplicateReport[] = [];
    const failures: string[] = [];
    try {
      for (const row of rows) {
        try {
          reports.push(
            await requestCopy({
              userId: workspace.userId,
              nodeId: row.id,
              duplicateId: generateId(IdType.Record),
              parentId: database.id,
            })
          );
        } catch (error) {
          failures.push(
            `${row.name || 'Untitled'}: ${error instanceof Error ? error.message : 'Could not duplicate.'}`
          );
        }
      }
    } finally {
      pasting = false;
    }

    const created = reports.map((report) => report.nodeId);
    if (created.length > 0) showInView(created);
    const notes = [...failures.slice(0, 3), ...describeCopies(reports)];
    if (failures.length > 3) notes.unshift(`${failures.length} rows failed.`);
    const options = {
      id: toastId,
      description: notes.length > 0 ? notes.join(' ') : undefined,
      duration: 15_000,
      action:
        created.length > 0
          ? { label: 'Undo', onClick: () => void undo(created) }
          : undefined,
    };
    if (created.length === 0) toast.error('Could not duplicate', options);
    else if (failures.length > 0)
      toast.warning(
        `Duplicated ${created.length} of ${rows.length} rows`,
        options
      );
    else
      toast.success(
        created.length === 1
          ? 'Duplicated 1 row'
          : `Duplicated ${created.length} rows`,
        options
      );
  };

  const latest = useRef({ selected, paste, workspace, database });
  latest.current = { selected, paste, workspace, database };

  useEffect(() => {
    let repeating = false;

    const inTable = (target: EventTarget | null) =>
      target instanceof Element &&
      (!!table.current?.contains(target) ||
        !!target.closest('[role="toolbar"][aria-label="Selected rows"]'));
    const owns = (event: ClipboardEvent) => {
      const { target } = event;
      if (event.defaultPrevented || isTextTarget(target) || !table.current)
        return false;
      // A dialog over the table has the keys, unless the table is in it.
      const dialogs = document.querySelectorAll('[role="dialog"]');
      const dialog = dialogs[dialogs.length - 1];
      if (dialog && !dialog.contains(table.current)) return false;
      if (activeTable) return activeTable === table;
      // A database opened as a page has only this one table.
      return !inline && target === document.body;
    };

    const pointerdown = (event: PointerEvent) => {
      if (inTable(event.target)) {
        if (table.current?.contains(event.target as Node)) activeTable = table;
      } else if (activeTable === table) activeTable = null;
    };
    const focusin = (event: FocusEvent) => {
      if (table.current?.contains(event.target as Node)) activeTable = table;
    };
    const keydown = (event: KeyboardEvent) => {
      repeating = event.repeat;
    };
    const copy = (event: ClipboardEvent) => {
      const { selected, workspace } = latest.current;
      if (
        selected.length === 0 ||
        !event.clipboardData ||
        !owns(event) ||
        hasSelectedText()
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      if (event.type === 'cut') {
        toast.info('Rows cannot be cut. Copy them instead.');
        return;
      }
      const { userId, workspaceId } = workspace;
      const list = document.createElement('div');
      for (const { id, name } of selected) {
        const line = document.createElement('p');
        line.append(nodeAnchor(workspaceId, id, name));
        list.append(line);
      }
      writeNodeClipboard(
        event.clipboardData,
        {
          userId,
          workspaceId,
          action: 'copy',
          nodes: selected.map(({ id, name }) => ({ id, name, type: 'record' })),
        },
        list.innerHTML,
        selected
          .map(({ id, name }) => nodeText(workspaceId, id, name))
          .join('\n')
      );
      toast.success(
        selected.length === 1
          ? 'Copied 1 row'
          : `Copied ${selected.length} rows`
      );
    };
    const pasteRows = (event: ClipboardEvent) => {
      const clipboard = readNodeClipboard(event.clipboardData);
      if (
        !clipboard ||
        clipboard.nodes.some(({ type }) => type !== 'record') ||
        !owns(event)
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      const { workspace, database, paste } = latest.current;
      if (repeating) return;
      if (
        clipboard.userId !== workspace.userId ||
        clipboard.workspaceId !== workspace.workspaceId
      )
        toast.error(
          'Rows from another workspace or account cannot be duplicated here.'
        );
      else if (!database.canCreateRecord)
        toast.error('You do not have permission to add rows here.');
      else if (pasting) toast.info('The last paste is still being duplicated.');
      else if (clipboard.nodes.length > MAX_PASTED_NODES)
        toast.error(
          `Up to ${MAX_PASTED_NODES} rows can be pasted at a time. Nothing was pasted.`
        );
      else void paste(clipboard);
    };

    // Before the editor an embedded table sits in, which would otherwise act
    // on its own selection.
    document.addEventListener('pointerdown', pointerdown, true);
    document.addEventListener('focusin', focusin);
    document.addEventListener('keydown', keydown, true);
    document.addEventListener('copy', copy, true);
    document.addEventListener('cut', copy, true);
    document.addEventListener('paste', pasteRows, true);
    return () => {
      if (activeTable === table) activeTable = null;
      document.removeEventListener('pointerdown', pointerdown, true);
      document.removeEventListener('focusin', focusin);
      document.removeEventListener('keydown', keydown, true);
      document.removeEventListener('copy', copy, true);
      document.removeEventListener('cut', copy, true);
      document.removeEventListener('paste', pasteRows, true);
    };
  }, [table, inline]);
};
