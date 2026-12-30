import { useCallback, useEffect, useState } from 'react';

import type { KeptStaticSite } from '@colanode/core';
import {
  describeStaticSite,
  StaticSiteProblems,
} from '@colanode/ui/components/pages/static-site-progress';
import { Button } from '@colanode/ui/components/ui/button';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { formatMegabytes } from '@colanode/ui/lib/transfer/format';

const POLL_INTERVAL = 3000;

const isOver = ({ progress }: KeptStaticSite) =>
  progress.state === 'done' || progress.state === 'failed';

/** The exports of this page that the server writes, or keeps for a while. */
export const KeptStaticSites = ({
  nodeId,
  revision,
  onDownload,
  onError,
}: {
  nodeId: string;
  /** Changes when another one has been asked for. */
  revision: number;
  onDownload: (url: string) => void;
  onError: (message: string | null) => void;
}) => {
  const { userId } = useWorkspace();
  const [kept, setKept] = useState<KeptStaticSite[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    const result = await window.colanode.executeMutation({
      type: 'page.share',
      action: 'list-static-sites',
      pageId: nodeId,
      userId,
    });
    return result.success && result.output.action === 'list-static-sites'
      ? result.output.exports
      : null;
  }, [nodeId, userId]);

  useEffect(() => {
    let isCurrent = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const found = await load();
      if (!isCurrent) return;
      if (found) setKept(found);
      // An older server has none, and nothing changes once all are over.
      if (found && !found.every(isOver))
        timer = setTimeout(() => void poll(), POLL_INTERVAL);
    };
    void poll();
    return () => {
      isCurrent = false;
      clearTimeout(timer);
    };
  }, [load, revision]);

  const act = async (
    action: 'download-static-site' | 'delete-static-site',
    exportId: string
  ) => {
    setBusyId(exportId);
    onError(null);
    const result = await window.colanode.executeMutation({
      type: 'page.share',
      action,
      pageId: nodeId,
      exportId,
      userId,
    });
    setBusyId(null);
    if (!result.success) return onError(result.error.message);
    if (result.output.action === 'download-static-site')
      onDownload(result.output.url);
    else setKept((all) => all.filter(({ id }) => id !== exportId));
  };

  if (!kept.length) return null;
  return (
    <ul aria-label="Exports on the server" className="space-y-2">
      {kept.map(({ id, startedAt, progress }) => {
        const { state, archive, error } = progress;
        return (
          // An update that was cut off, as the window deletes it otherwise.
          <li key={id} className="space-y-2 rounded-md border p-2">
            <p>
              {new Date(startedAt).toLocaleString()}
              {progress.update &&
                'added' in progress.update &&
                ' · only changes, for updating a folder'}
              {archive &&
                ` · ${formatMegabytes(archive.size)} · kept until ${new Date(archive.expiresAt).toLocaleString()}`}
            </p>
            {state === 'failed' ? (
              <p role="alert">{error ?? 'The export failed.'}</p>
            ) : (
              !archive && (
                <p className="text-muted-foreground">
                  {describeStaticSite(progress)} You can close this window and
                  come back later.
                </p>
              )
            )}
            <StaticSiteProblems progress={progress} />
            <div className="flex gap-2">
              {archive && (
                <Button
                  size="sm"
                  disabled={busyId === id}
                  onClick={() => void act('download-static-site', id)}
                >
                  Download
                </Button>
              )}
              <Button
                size="sm"
                variant="outline"
                disabled={busyId === id}
                onClick={() => void act('delete-static-site', id)}
              >
                {isOver({ id, startedAt, progress }) ? 'Delete' : 'Stop'}
              </Button>
            </div>
          </li>
        );
      })}
    </ul>
  );
};
