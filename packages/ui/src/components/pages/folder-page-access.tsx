// Added in the Tsuzunowa fork.
import { useEffect, useId, useRef, useState } from 'react';

import type { PageShareFolderPreview as Preview } from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

export const FolderPageAccess = ({
  pageId,
  subject,
  name,
  enabled,
  disabled,
  save,
}: {
  pageId: string;
  subject: Preview['subject'];
  name: string;
  enabled: boolean;
  disabled: boolean;
  save: (enabled: boolean, token?: string) => Promise<void>;
}) => {
  const { userId } = useWorkspace();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [review, setReview] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!review) return;
    const timer = window.setTimeout(
      () => {
        setReview(undefined);
        setError('Preview expired. Review the pages again.');
      },
      Math.max(0, Date.parse(review.expiresAt) - Date.now())
    );
    return () => window.clearTimeout(timer);
  }, [review]);
  const cancel = () => {
    setReview(undefined);
    trigger.current?.focus();
  };
  const act = async () => {
    if (busy || disabled) return;
    if (review && Date.parse(review.expiresAt) <= Date.now()) {
      cancel();
      setError('Preview expired. Review the pages again.');
      return;
    }
    setBusy(true);
    setError('');
    const loading = !enabled && !review;
    try {
      if (loading) {
        const result = await window.colanode.executeMutation({
          type: 'page.share',
          action: 'preview-folder-descendants',
          userId,
          pageId,
          subject,
        });
        if (
          !result.success ||
          result.output.action !== 'preview-folder-descendants'
        )
          throw Error();
        const data = result.output.preview;
        const target = data.subject;
        if (
          !data.previewToken ||
          data.page.id !== pageId ||
          data.includeFolderDescendants ||
          !data.includesFuturePages ||
          !Array.isArray(data.pages) ||
          !data.pages.every(
            (page) =>
              page.id &&
              typeof page.name === 'string' &&
              Array.isArray(page.path) &&
              page.path.every((item) => typeof item.name === 'string')
          ) ||
          !(subject.kind === 'viewer'
            ? target.kind === 'viewer' && target.viewerId === subject.viewerId
            : target.kind === 'group' && target.groupId === subject.groupId) ||
          !(Date.parse(data.expiresAt) > Date.now())
        )
          throw Error();
        setReview(data);
      } else {
        setReview(undefined);
        await save(!enabled, review?.previewToken);
      }
    } catch {
      setReview(undefined);
      setError(
        loading
          ? 'Could not preview folder pages. Try again.'
          : 'Could not confirm the change. Reopen sharing to check access.'
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="min-w-0 space-y-1 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-x-2">
        <span role="status">Pages in folders · {enabled ? 'On' : 'Off'}</span>
        <Button
          ref={trigger}
          type="button"
          size="sm"
          variant="link"
          aria-label={
            review
              ? `Cancel review for ${name}`
              : enabled
                ? `Turn off folder sharing for ${name}`
                : `Review folder pages for ${name}`
          }
          aria-expanded={enabled ? undefined : !!review}
          aria-controls={review ? id : undefined}
          disabled={disabled}
          aria-disabled={busy || disabled}
          onClick={review ? cancel : () => void act()}
        >
          {busy
            ? 'Please wait…'
            : enabled
              ? 'Turn off'
              : review
                ? 'Cancel'
                : 'Review pages'}
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {review && !enabled && (
        <section
          id={id}
          aria-label={`Folder pages for ${name}`}
          className="space-y-2 rounded-md bg-muted p-3 [overflow-wrap:anywhere]"
        >
          <p role="status" className="font-medium">
            {review.pages.length
              ? `Pages in folders (${review.pages.length})`
              : 'No pages in folders yet.'}
          </p>
          {review.pages.length > 0 && (
            <ul
              tabIndex={0}
              aria-label="Pages to share"
              className="max-h-36 list-disc space-y-1 overflow-y-auto pl-4 focus-visible:outline-ring"
            >
              {review.pages.map((page) => (
                <li key={page.id}>
                  {[...page.path, page]
                    .map((item) => item.name || 'Untitled')
                    .join(' › ')}
                </li>
              ))}
            </ul>
          )}
          <p>
            {name} will have view access to these pages under{' '}
            <strong>{review.page.name || 'Untitled'}</strong> and pages added to
            folders later. Files and databases directly inside folders and
            linked items are excluded. Other permissions still apply.
          </p>
          <Button
            size="sm"
            type="button"
            disabled={busy || disabled}
            onClick={() => void act()}
          >
            Turn on folder sharing
          </Button>
        </section>
      )}
    </div>
  );
};
