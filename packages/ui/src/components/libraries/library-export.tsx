import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FolderDown } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

import { formatDate } from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import { Spinner } from '@colanode/ui/components/ui/spinner';

const KEY = ['library', 'export'];

const useExport = () => {
  const queries = useQueryClient();
  const [isPending, setIsPending] = useState(false);

  const run = async () => {
    setIsPending(true);
    try {
      const result = await window.colanode.library!.export();
      if (result?.missing) {
        toast.warning(
          `The library was exported, but ${result.missing} attachment(s) are missing from this PC and could not be included.`,
          { duration: Infinity, closeButton: true }
        );
      } else if (result) {
        toast.success('The library was exported.');
      }
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : 'The library could not be exported.'
      );
    } finally {
      setIsPending(false);
      await queries.invalidateQueries({ queryKey: KEY });
    }
  };
  return { run, isPending };
};

export const LibraryExport = () => {
  const { run, isPending } = useExport();
  const state = useQuery({
    queryKey: KEY,
    queryFn: () => window.colanode.library!.getExportState(),
  });

  return (
    <div className="flex items-center justify-between gap-6">
      <div className="flex-1 space-y-1">
        <h3 className="font-semibold">Export to a file</h3>
        <p className="text-sm text-muted-foreground">
          Everything in this library, with its attachments, in one file. This
          library is on this PC only, so keep the file somewhere else. It is not
          encrypted: whoever has it can read it.
        </p>
        {state.data && (
          <p className="text-sm">
            Last exported:{' '}
            {state.data.exportedAt
              ? formatDate(state.data.exportedAt)
              : 'never'}
          </p>
        )}
      </div>
      <Button variant="outline" disabled={isPending} onClick={() => void run()}>
        {isPending ? <Spinner /> : <FolderDown className="size-4" />}
        Export…
      </Button>
    </div>
  );
};

/** Says so when the only copy of recent work is on this PC. */
export const LibraryExportReminder = () => {
  const { run } = useExport();
  const latest = useRef(run);
  latest.current = run;

  useEffect(() => {
    let id: string | number | undefined;
    let left = false;
    window.colanode.library?.getExportState().then(
      ({ isDue, copyProblem }) => {
        if (left) return;
        if (copyProblem) {
          id = toast.warning(
            `No automatic copy of this library could be made since ${formatDate(copyProblem.since)}. ${copyProblem.message}`,
            { duration: Infinity, closeButton: true }
          );
          return;
        }
        if (!isDue) return;
        id = toast.info(
          'This library has changes that are on this PC only. Export it to keep a copy.',
          {
            duration: Infinity,
            closeButton: true,
            action: {
              label: 'Export…',
              onClick: () => void latest.current(),
            },
          }
        );
      },
      () => {}
    );
    return () => {
      left = true;
      if (id !== undefined) toast.dismiss(id);
    };
  }, []);
  return null;
};
