import { useEffect, useRef, useState } from 'react';

import {
  type SiteFolderResult,
  type StaticSiteProgress,
  updateSiteFolder,
} from '@colanode/core';
import {
  describeStaticSite,
  StaticSiteProblems,
} from '@colanode/ui/components/pages/static-site-progress';
import { Button } from '@colanode/ui/components/ui/button';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import {
  canPickFolder,
  createSha256,
  pickSiteFolder,
} from '@colanode/ui/lib/site-folder';
import { formatMegabytes } from '@colanode/ui/lib/transfer/format';

const POLL_INTERVAL = 1000;

const reasons = {
  damaged: 'The list of files in the folder was damaged',
  'other-format': 'The export in the folder was from another version',
  'other-page': 'The folder had the export of another page',
};

/** It goes on when the dialog closes. Two in one folder would collide. */
let isUpdating = false;

const describeResult = (result: SiteFolderResult) => {
  const { added, changed, removed, unchanged, others, received } = result;
  const count = (value: number) => value.toLocaleString();
  return [
    result.reason &&
      `${reasons[result.reason]}, so all of it was written anew.`,
    added + changed + removed
      ? `The folder is up to date: ${count(added)} files added, ${count(changed)} changed, ${count(removed)} deleted, ${count(unchanged)} unchanged. Downloaded ${formatMegabytes(received)}.`
      : 'The folder was up to date already.',
    others > 0 && `${count(others)} other files in the folder were left alone.`,
  ]
    .filter(Boolean)
    .join(' ');
};

/** Brings an earlier export in a folder on this computer up to date. */
export const StaticSiteFolderUpdate = ({
  nodeId,
  everything,
  maxFileSize,
  disabled,
}: {
  nodeId: string;
  everything: boolean;
  maxFileSize: number | null;
  disabled: boolean;
}) => {
  const { userId } = useWorkspace();
  const [status, setStatus] = useState<string | null>(null);
  const [progress, setProgress] = useState<StaticSiteProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const shown = useRef(true);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);

  const update = async () => {
    if (isUpdating)
      return setError('Another folder is being updated. Please wait for it.');
    isUpdating = true;
    setError(null);
    setStatus(null);
    setProgress(null);
    const target = { type: 'page.share', pageId: nodeId, userId } as const;
    const show = (text: string) => shown.current && setStatus(text);
    let exportId: string | null = null;
    try {
      const folder = await pickSiteFolder();
      if (!folder) return;
      setBusy(true);
      show('Comparing the folder…');
      let last: StaticSiteProgress | null = null;
      const result = await updateSiteFolder({
        folder,
        createHash: createSha256,
        onProgress: (received, total) =>
          show(
            `Updating the folder: ${formatMegabytes(received)} of ${formatMegabytes(total)}`
          ),
        request: async (previous) => {
          const asked = await window.colanode.executeMutation({
            ...target,
            action: 'keep-static-site',
            everything,
            maxFileSize,
            ...(previous && { previous }),
          });
          if (!asked.success) throw new Error(asked.error.message);
          if (asked.output.action !== 'keep-static-site')
            throw new Error('The export did not start.');
          const id = (exportId = asked.output.exportId);
          for (;;) {
            const read = await window.colanode.executeMutation({
              ...target,
              action: 'read-static-site',
              exportId: id,
            });
            if (!read.success) throw new Error(read.error.message);
            if (read.output.action !== 'read-static-site') continue;
            last = read.output.progress;
            if (last.state === 'failed')
              throw new Error(last.error ?? 'The export failed.');
            if (last.archive) break;
            show(describeStaticSite(last));
            await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL));
          }
          const { archive, update: changes } = last;
          return {
            size: archive.size,
            reason: changes && 'reason' in changes ? changes.reason : undefined,
            open: async (start, end) => {
              // An address works once.
              const opened = await window.colanode.executeMutation({
                ...target,
                action: 'download-static-site',
                exportId: id,
              });
              if (!opened.success) throw new Error(opened.error.message);
              if (opened.output.action !== 'download-static-site')
                throw new Error('The download did not start.');
              const response = await fetch(opened.output.url, {
                headers: { Range: `bytes=${start}-${end}` },
              });
              if (response.status !== 206 || !response.body)
                throw new Error(`The server answered ${response.status}.`);
              return response.body;
            },
          };
        },
      });
      if (!shown.current) return;
      setStatus(describeResult(result));
      setProgress(last);
    } catch (cause) {
      if (!shown.current) return;
      setStatus(null);
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      isUpdating = false;
      if (shown.current) setBusy(false);
      // It is in the folder now, or not wanted.
      if (exportId)
        void window.colanode.executeMutation({
          ...target,
          action: 'delete-static-site',
          exportId,
        });
    }
  };

  return (
    <div className="space-y-2">
      <Button
        variant="outline"
        disabled={busy || disabled || !canPickFolder()}
        onClick={() => void update()}
      >
        Update a folder
      </Button>
      <p className="text-muted-foreground">
        {canPickFolder()
          ? 'Choose the folder of an earlier export. Only what changed is downloaded, and pages, rows and attachments that are gone or hidden now are deleted from it. An empty folder gets everything.'
          : 'Updating the folder of an earlier export needs Chrome or Edge and a secure address (https). Otherwise export everything again, and unpack it into an empty folder: unpacked over the old one, deleted and hidden pages would stay.'}
      </p>
      {status && (
        <p role="status">
          {status}
          {busy && ' Keep this window open.'}
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {progress && <StaticSiteProblems progress={progress} />}
    </div>
  );
};
