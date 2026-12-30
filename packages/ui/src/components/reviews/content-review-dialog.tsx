import { eq, useLiveQuery } from '@tanstack/react-db';
import { useEffect, useState } from 'react';

import type {
  ContentReviewAction,
  ContentReviewItem,
  ContentReviewResponse,
} from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@colanode/ui/components/ui/dialog';
import { Input } from '@colanode/ui/components/ui/input';
import { Link } from '@colanode/ui/components/ui/link';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

// A server from before `canPublish` lists only destinations that can be read,
// and answers when one is not enough.
const canPublish = (review: ContentReviewItem) =>
  review.status === 'approved' && review.canPublish !== false;

export const ContentReviewDialog = ({
  nodeId,
  rootId,
}: {
  nodeId: string;
  rootId: string;
}) => {
  const workspace = useWorkspace();
  const [open, setOpen] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const [data, setData] = useState<ContentReviewResponse | null>(null);
  const [target, setTarget] = useState(''),
    [comment, setComment] = useState('');
  const spaces = useLiveQuery(
    (q) =>
      q
        .from({ nodes: workspace.collections.nodes })
        .where(({ nodes }) => eq(nodes.type, 'space')),
    [workspace.userId]
  );
  const act = async (operation: ContentReviewAction | { action: 'list' }) => {
    setBusy(true);
    setError('');
    try {
      const result = await window.colanode.executeMutation({
        type: 'content.review',
        userId: workspace.userId,
        nodeId,
        operation,
      });
      if (!result.success) throw Error(result.error.message);
      setData(result.output);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load reviews.');
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    if (open) void act({ action: 'list' });
  }, [open, nodeId]);
  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        Review &amp; publish
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>Review → approve → publish</DialogTitle>
            <DialogDescription>
              Submit a fixed version from the server. Later draft edits stay in
              the production Space. Published versions are read-only copies in
              the selected Space.
            </DialogDescription>
          </DialogHeader>
          <p className="text-xs text-muted-foreground">
            Trial scope: text content and basic database fields. Embedded pages,
            databases, files, mentions and user/relation fields are not
            supported yet. Draft Space permissions still control who can read
            drafts.
          </p>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <form
            className="flex flex-wrap items-end gap-2 rounded border p-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (target && !busy)
                void act({ action: 'submit', targetSpaceId: target });
            }}
          >
            <label className="flex flex-col gap-1 text-sm">
              Publication Space
              <select
                aria-label="Publication Space"
                value={target}
                disabled={busy}
                onChange={(e) => setTarget(e.target.value)}
                className="h-9 max-w-80 rounded border bg-background px-2"
              >
                <option value="">Choose a Space</option>
                {spaces.data
                  .filter((n) => n.type === 'space' && n.id !== rootId)
                  .map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.type === 'space' ? n.name : ''}
                    </option>
                  ))}
              </select>
            </label>
            <Button type="submit" disabled={!target || busy}>
              Submit server version for review
            </Button>
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={() => void act({ action: 'list' })}
            >
              Refresh
            </Button>
          </form>
          <p className="text-xs text-muted-foreground">
            Wait for draft sync before submitting. Review the saved version
            below. Approval belongs to a draft Space admin; publishing also
            requires edit access to the destination.
          </p>
          <label className="text-sm">
            Review comment
            <Input
              aria-label="Review comment"
              value={comment}
              maxLength={2000}
              onChange={(e) => setComment(e.target.value)}
            />
          </label>
          {busy && <p role="status">Loading…</p>}
          {data?.reviews.length === 0 && (
            <p className="text-sm">No review versions yet.</p>
          )}
          {data?.reviews.map((review) => (
            <article
              key={review.id}
              className="space-y-3 rounded border p-4"
              aria-label={`Review version ${review.version}`}
            >
              <h3 className="font-semibold">
                v{review.version} · {review.name}
              </h3>
              <p className="text-sm">
                Status: {review.status} · Destination:{' '}
                {review.targetSpaceName ??
                  'a Space that you cannot open, or that was deleted'}
              </p>
              <p className="text-xs text-muted-foreground">
                Submitted by {review.submittedBy} ·{' '}
                {new Date(review.submittedAt).toLocaleString()}
                {review.decidedBy
                  ? ` · Decision: ${review.decidedBy} · ${new Date(review.decidedAt!).toLocaleString()}`
                  : ''}
              </p>
              <pre className="max-h-52 overflow-auto whitespace-pre-wrap rounded bg-muted/40 p-3 text-sm">
                {review.preview || '(Empty body)'}
              </pre>
              {review.comment && (
                <p className="text-sm">Comment: {review.comment}</p>
              )}
              {review.status === 'approved' && !canPublish(review) && (
                <p className="text-sm text-muted-foreground">
                  {review.targetSpaceId === null
                    ? 'You cannot publish this version, because its destination is not available to you.'
                    : 'Only someone who can edit the destination can publish this version.'}
                </p>
              )}
              <div className="flex flex-wrap gap-2">
                {review.status === 'in_review' && data.canApprove && (
                  <>
                    <Button
                      disabled={busy}
                      onClick={() =>
                        void act({
                          action: 'approve',
                          reviewId: review.id,
                          comment,
                        })
                      }
                    >
                      Approve v{review.version}
                    </Button>
                    <Button
                      variant="outline"
                      disabled={busy}
                      onClick={() =>
                        void act({
                          action: 'request_changes',
                          reviewId: review.id,
                          comment,
                        })
                      }
                    >
                      Request changes v{review.version}
                    </Button>
                  </>
                )}
                {canPublish(review) && (
                  <Button
                    disabled={busy}
                    onClick={() =>
                      void act({ action: 'publish', reviewId: review.id })
                    }
                  >
                    Publish approved v{review.version}
                  </Button>
                )}
                {review.publishedNodeId && (
                  <Link
                    from="/workspace/$userId"
                    to="$nodeId"
                    params={{ nodeId: review.publishedNodeId }}
                    className="text-sm underline"
                    onClick={() => setOpen(false)}
                  >
                    Open published v{review.version}
                  </Link>
                )}
              </div>
            </article>
          ))}
        </DialogContent>
      </Dialog>
    </>
  );
};
