import type { StaticSiteProgress } from '@colanode/core';
import { formatMegabytes } from '@colanode/ui/lib/transfer/format';

export const describeStaticSite = (
  progress: StaticSiteProgress | null
): string => {
  if (!progress || progress.state === 'waiting') return 'Starting…';
  if (progress.state === 'reading') return 'Reading pages and databases…';
  const { files, totalFiles, bytes, totalBytes, pages, totalPages } = progress;
  if (progress.state === 'done')
    return `The server has sent all of it: ${totalPages.toLocaleString()} pages and rows, ${totalFiles.toLocaleString()} attachments.`;
  return files < totalFiles
    ? `Attachments: ${files.toLocaleString()} / ${totalFiles.toLocaleString()} (${formatMegabytes(bytes)} of ${formatMegabytes(totalBytes)})`
    : `Pages: ${pages.toLocaleString()} / ${totalPages.toLocaleString()}`;
};

/** The files that should be in a finished export and are not. */
export const StaticSiteProblems = ({
  progress,
}: {
  progress: StaticSiteProgress;
}) =>
  progress.state === 'done' && progress.problemCount > 0 ? (
    <div className="space-y-1">
      <p role="alert">
        {progress.problemCount.toLocaleString()}{' '}
        {progress.problemCount === 1 ? 'file' : 'files'} could not be read and{' '}
        {progress.problemCount === 1 ? 'is' : 'are'} not in the export. The same
        list is in it as missing-files.html.
      </p>
      <ul className="max-h-40 list-disc overflow-y-auto ps-5 wrap-anywhere">
        {progress.problems.map(({ page, file, reason }, index) => (
          <li key={index}>
            {page} — {file}: {reason}
          </li>
        ))}
      </ul>
    </div>
  ) : null;
