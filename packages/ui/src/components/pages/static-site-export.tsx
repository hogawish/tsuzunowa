import { useEffect, useRef, useState } from 'react';

import type { StaticSiteProgress } from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import { Checkbox } from '@colanode/ui/components/ui/checkbox';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { formatMegabytes } from '@colanode/ui/lib/transfer/format';

const POLL_INTERVAL = 3000;
/** How often in a row the progress may stay unknown before we give up. */
const MAX_MISSES = 5;
/** The address no longer works after a minute, so nothing starts later. */
const START_WITHIN = 75_000;

const sizes = [
  { label: 'All attachments', value: null },
  { label: 'Attachments up to 100 MB', value: 100_000_000 },
  { label: 'Attachments up to 10 MB', value: 10_000_000 },
  { label: 'No attachments', value: 0 },
];

const describe = (progress: StaticSiteProgress | null): string => {
  if (!progress || progress.state === 'waiting') return 'Starting…';
  if (progress.state === 'reading') return 'Reading pages and databases…';
  const { files, totalFiles, bytes, totalBytes, pages, totalPages } = progress;
  if (progress.state === 'done')
    return `The server has sent all of it: ${totalPages.toLocaleString()} pages and rows, ${totalFiles.toLocaleString()} attachments.`;
  return files < totalFiles
    ? `Attachments: ${files.toLocaleString()} / ${totalFiles.toLocaleString()} (${formatMegabytes(bytes)} of ${formatMegabytes(totalBytes)})`
    : `Pages: ${pages.toLocaleString()} / ${totalPages.toLocaleString()}`;
};

/** Writes this and everything below it as web pages that open anywhere. */
export const StaticSiteExport = ({
  nodeId,
  disabled,
}: {
  nodeId: string;
  disabled: boolean;
}) => {
  const { userId } = useWorkspace();
  const [everything, setEverything] = useState(false);
  const [size, setSize] = useState(0);
  const [running, setRunning] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [progress, setProgress] = useState<StaticSiteProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const shown = useRef(true);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);

  useEffect(() => {
    if (!running) return;
    const startedAt = Date.now();
    let misses = 0;
    let timer: ReturnType<typeof setTimeout>;
    let isCurrent = true;
    const poll = async () => {
      const result = await window.colanode.executeMutation({
        type: 'page.share',
        action: 'read-static-site',
        pageId: nodeId,
        exportId: running,
        userId,
      });
      if (!isCurrent) return;
      if (result.success && result.output.action === 'read-static-site') {
        misses = 0;
        const { progress: current } = result.output;
        setProgress(current);
        if (current.state === 'failed')
          setError(current.error ?? 'The export failed.');
        if (current.state === 'failed' || current.state === 'done')
          return setRunning(null);
        if (
          current.state === 'waiting' &&
          Date.now() - startedAt > START_WITHIN
        ) {
          setError('The download did not start. Please try again.');
          return setRunning(null);
        }
      } else if (++misses >= MAX_MISSES) {
        setError(
          'Could not read how far the export is. The download may still be running in the browser.'
        );
        return setRunning(null);
      }
      timer = setTimeout(() => void poll(), POLL_INTERVAL);
    };
    timer = setTimeout(() => void poll(), 1000);
    return () => {
      isCurrent = false;
      clearTimeout(timer);
    };
  }, [running, nodeId, userId]);

  const start = async () => {
    setStarting(true);
    setError(null);
    setProgress(null);
    const result = await window.colanode.executeMutation({
      type: 'page.share',
      action: 'start-static-site',
      pageId: nodeId,
      everything,
      maxFileSize: sizes[size]!.value,
      userId,
    });
    if (!shown.current) return;
    setStarting(false);
    if (!result.success) return setError(result.error.message);
    if (result.output.action !== 'start-static-site') return;
    setUrl(result.output.url);
    setRunning(result.output.exportId);
  };

  const busy = starting || running !== null;
  const problems = progress?.problems ?? [];

  return (
    <section
      aria-label="Static web pages"
      className="space-y-3 border-t pt-3 text-sm"
    >
      <div className="space-y-1">
        <p className="font-medium">Export as static web pages</p>
        <p className="text-muted-foreground">
          One ZIP with this and everything below it, to open in any browser
          without Tsuzunowa. Databases keep their views and can be filtered,
          sorted and searched. Rows and columns that no view shows are left out.
          It holds what the server has, so wait for edits to sync first.
        </p>
      </div>
      <label className="flex flex-wrap items-center gap-2">
        Attachments
        <select
          className="h-8 rounded-md border bg-background px-2"
          value={size}
          disabled={busy || disabled}
          onChange={(event) => setSize(Number(event.target.value))}
        >
          {sizes.map(({ label }, index) => (
            <option key={label} value={index}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <label className="flex items-start gap-2">
        <Checkbox
          checked={everything}
          disabled={busy || disabled}
          onCheckedChange={(value) => setEverything(value === true)}
        />
        Also add a table with all rows and columns to each database, including
        those its views hide
      </label>
      <Button disabled={busy || disabled} onClick={() => void start()}>
        Download web pages
      </Button>
      {(busy || progress?.state === 'done') && (
        <p role="status">
          {describe(progress)}
          {busy &&
            ' The browser saves the file, and you can close this window.'}
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {progress?.state === 'done' && progress.problemCount > 0 && (
        <div className="space-y-1">
          <p role="alert">
            {progress.problemCount.toLocaleString()}{' '}
            {progress.problemCount === 1 ? 'file' : 'files'} could not be read
            and {progress.problemCount === 1 ? 'is' : 'are'} not in the export.
            The same list is in it as missing-files.html.
          </p>
          <ul className="max-h-40 list-disc overflow-y-auto ps-5 wrap-anywhere">
            {problems.map(({ page, file, reason }, index) => (
              <li key={index}>
                {page} — {file}: {reason}
              </li>
            ))}
          </ul>
        </div>
      )}
      {/* A frame, so that an answer other than a file leaves the app alone. */}
      {url && (
        <iframe key={url} src={url} title="Download" className="hidden" />
      )}
    </section>
  );
};
