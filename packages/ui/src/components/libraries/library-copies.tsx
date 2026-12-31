import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { toast } from 'sonner';

import type { LibraryCopies as Copies } from '@colanode/client/services';
import { formatDate } from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import { Checkbox } from '@colanode/ui/components/ui/checkbox';
import { Spinner } from '@colanode/ui/components/ui/spinner';

const KEY = ['library', 'copies'];

/** Has a copy of the library made every day, in a folder the person picks. */
export const LibraryCopies = () => {
  const queries = useQueryClient();
  const [isPending, setIsPending] = useState(false);
  const { data } = useQuery({
    queryKey: KEY,
    queryFn: () => window.colanode.library!.getCopies(),
  });
  if (!data) return null;

  const run = async (change: () => Promise<Copies | null>) => {
    setIsPending(true);
    try {
      const changed = await change();
      if (changed) queries.setQueryData(KEY, changed);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : 'Something went wrong.'
      );
    } finally {
      setIsPending(false);
    }
  };
  const choose = () => run(() => window.colanode.library!.chooseCopyFolder());

  return (
    <div className="flex items-center justify-between gap-6">
      <div className="min-w-0 flex-1 space-y-1">
        <label className="flex items-center gap-2 font-semibold">
          <Checkbox
            checked={data.isOn}
            disabled={isPending}
            onCheckedChange={(checked) =>
              void (checked === true && !data.folder
                ? choose()
                : run(() =>
                    window.colanode.library!.setCopies(checked === true)
                  ))
            }
          />
          Copy to a folder every day
        </label>
        <p className="text-sm text-muted-foreground">
          The same file as an export, made while the app is open and something
          has changed. The last three are kept. Pick a folder on another drive,
          so that a copy is left when this device is lost. The files are not
          encrypted.
        </p>
        {data.folder && <p className="break-all text-sm">{data.folder}</p>}
        {data.isOn && data.copiedAt && (
          <p className="text-sm">Last copied: {formatDate(data.copiedAt)}</p>
        )}
        {data.isOn && data.failure && (
          <p role="alert" className="text-sm text-destructive">
            The last copy could not be made. {data.failure.message}
          </p>
        )}
      </div>
      <Button
        variant="outline"
        disabled={isPending}
        onClick={() => void choose()}
      >
        {isPending && <Spinner />}
        Choose folder…
      </Button>
    </div>
  );
};
