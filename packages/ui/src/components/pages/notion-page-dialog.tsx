import { useEffect, useRef, useState } from 'react';

import type { LocalPageNode } from '@colanode/client/types';
import {
  parseNotionSourceUrl,
  type NotionConnection,
  type NotionPageTransferApi,
  type NotionPageTransferState,
  type NotionPageComparison,
  type NotionPageSelection,
  type NotionPagePreview,
  type NotionPageOperation,
  type NotionPagePushApproval,
} from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogHeader,
} from '@colanode/ui/components/ui/dialog';
import { Input } from '@colanode/ui/components/ui/input';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

import { Comparison, Differences } from './notion-page-comparison';
import { NotionPageText } from './notion-page-text';

const canonical = (id: string) =>
  parseNotionSourceUrl('https://www.notion.so/' + id)?.canonicalUrl;
const sourceUrl = (value: string) =>
  parseNotionSourceUrl(value)?.canonicalUrl ??
  (/^[a-f0-9-]+$/i.test(value.trim()) ? canonical(value.trim()) : undefined);
function useExpired(expires?: string) {
  const [, tick] = useState(0);
  const time = expires ? Date.parse(expires) : Infinity;
  useEffect(() => {
    if (!Number.isFinite(time) || time <= Date.now()) return;
    const timer = setTimeout(() => tick((n) => n + 1), time - Date.now() + 1);
    return () => clearTimeout(timer);
  }, [time]);
  return !(time > Date.now());
}
type JournalState = NotionPageTransferState & {
  recentOperations?: NotionPageOperation[];
};
export function NotionPageDialog({
  page,
  onClose,
  api,
}: {
  page: LocalPageNode;
  onClose: () => void;
  api: NotionPageTransferApi;
}) {
  const { userId } = useWorkspace();
  const [client] = useState(() => api);
  const [state, setState] = useState<JournalState>();
  const [connections, setConnections] = useState<NotionConnection[]>([]);
  const [connectionId, setConnectionId] = useState('');
  const [source, setSource] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [data, setData] = useState<NotionPageComparison>();
  const [selections, change] = useState<NotionPageSelection[]>([]);
  const [preview, setPreview] = useState<NotionPagePreview>();
  const [operation, setOperation] = useState<NotionPageOperation>();
  const [unknownPreview, setUnknownPreview] = useState<string>();
  const recent = state?.canCompare ? (state.recentOperations ?? []) : [];
  const inspect = (result: NotionPageOperation) => {
    setOperation(result);
    setState(
      (previous) =>
        previous && {
          ...previous,
          recentOperations: [
            result,
            ...(previous.recentOperations ?? []).filter(
              (op) => op.id !== result.id
            ),
          ].slice(0, 10),
        }
    );
    if (result.previewId === unknownPreview) setUnknownPreview(undefined);
    start();
  };
  const [approval, setApproval] = useState<NotionPagePushApproval>();
  const [confirmed, setConfirmed] = useState(false);
  const [race, setRace] = useState(false);
  const [discard, setDiscard] = useState(false);
  const token = useRef<HTMLInputElement>(null);
  const sequence = useRef(0),
    lock = useRef(false);
  const body = useRef<HTMLDivElement>(null);
  const target = sourceUrl(source);
  const connection = connections.find((c) => c.id === connectionId);
  const binding = state?.binding;
  const linked =
    !!binding &&
    binding.connectionId === connectionId &&
    canonical(binding.sourcePageId) === target;
  const pushing = selections.some((s) => s.direction === 'push');
  const stale = useExpired(data?.expiresAt);
  const previewExpired = useExpired(preview?.expiresAt);
  const approvalExpired = useExpired(approval?.expiresAt);
  const needsApproval = pushing && (!approval || approvalExpired);
  const applying = busy === 'Applying changes…';
  const start = () => {
    if (body.current) {
      body.current.scrollTop = 0;
      body.current.focus();
    }
  };
  const clearPreview = () => {
    setPreview(undefined);
    setConfirmed(false);
    setRace(false);
  };
  const show = (next?: NotionPageComparison) => {
    clearPreview();
    setData(next);
    setApproval(undefined);
    setOperation(undefined);
    change([]);
    setDiscard(false);
    start();
  };
  useEffect(() => {
    const id = ++sequence.current;
    void Promise.all([
      client.state(),
      window.colanode
        .executeMutation({
          type: 'notion.migration',
          action: 'connections',
          userId,
        })
        .catch(() => null),
    ])
      .then(([s, r]) => {
        if (id !== sequence.current) return;
        if (!s.canCompare) throw Error();
        setState(s);
        if (!r?.success) {
          setError(
            'Connections unavailable. You can still check recent transfers.'
          );
          return;
        }
        setConnections(
          (r.output.connections ?? []).filter(
            (c) => c.enabled && !c.credentialsUnavailable && !c.restricted
          )
        );
        if (s.binding) {
          setConnectionId(s.binding.connectionId);
          setSource(canonical(s.binding.sourcePageId) ?? '');
        } else if (s.candidates.length === 1)
          setSource(sourceUrl(s.candidates[0]!.url) ?? '');
      })
      .catch(() => {
        if (id === sequence.current)
          setError(
            'Comparison unavailable. Check your access and Notion connection.'
          );
      });
    return () => {
      sequence.current++;
    };
  }, [client, userId]);
  // Only restore an exact match. A concurrent transfer may be newer.
  const restore = (snapshot: JournalState, previewId: string) => {
    setState(snapshot);
    if (!snapshot.canCompare) {
      setUnknownPreview(undefined);
      setOperation(undefined);
      setError('Comparison access changed.');
      return;
    }
    const match = snapshot.recentOperations?.find(
      (op) => op.previewId === previewId
    );
    if (match) {
      setOperation(match);
      setUnknownPreview(undefined);
      setError('');
    }
  };
  const run = async (label: string, operation: () => Promise<() => void>) => {
    if (lock.current) return;
    lock.current = true;
    const id = ++sequence.current;
    setBusy(label);
    setError('');
    try {
      const commit = await operation();
      if (id === sequence.current) commit();
    } catch {
      if (id === sequence.current) {
        clearPreview();
        setError(
          label === 'Applying changes…'
            ? 'The result is unknown. Inspect both pages before making another change.'
            : 'Request failed. Check access, connection and pending edits, then refresh.'
        );
        if (label === 'Applying changes…' || label === 'Comparing pages…')
          show();
        if (label === 'Applying changes…' && preview) {
          setUnknownPreview(preview.id);
          const snapshot = await client.state().catch(() => null);
          if (snapshot && id === sequence.current)
            restore(snapshot, preview.id);
        }
      }
    } finally {
      lock.current = false;
      if (id === sequence.current) setBusy('');
    }
  };
  const checkBinding = (result: NotionPageComparison) => {
    if (
      result.binding.pageId !== page.id ||
      result.binding.connectionId !== connectionId ||
      canonical(result.binding.sourcePageId) !== target ||
      result.binding.id !== data?.binding.id
    )
      throw Error();
    return () => show(result);
  };
  const compare = () =>
    run('Comparing pages…', async () => {
      if (!target || !connection || !state?.canCompare) throw Error();
      const request = sequence.current;
      const current = linked
        ? await client.state()
        : await client.link({ connectionId, source: target, confirm: true });
      if (
        !current.canCompare ||
        current.binding?.connectionId !== connectionId ||
        canonical(current.binding.sourcePageId) !== target
      )
        throw Error();
      if (request !== sequence.current) return () => {};
      const next = await client.compare();
      if (
        next.binding.id !== current.binding.id ||
        next.binding.pageId !== page.id ||
        canonical(next.binding.sourcePageId) !== target ||
        next.binding.connectionId !== connectionId
      )
        throw Error();
      return () => {
        setState(current);
        show(next);
      };
    });
  const refresh = () => {
    if (selections.length && !discard) {
      setDiscard(true);
      return;
    }
    setDiscard(false);
    void compare();
  };
  const editable =
    !!state?.canEdit &&
    !state.localPending &&
    !stale &&
    !!data?.local.complete &&
    !!data.notion.complete;
  const canApprove = editable && !!state?.canApprovePush;
  const approve = () =>
    run('Checking approval…', async () => {
      const value = token.current?.value.trim();
      if (token.current) token.current.value = '';
      if (!data || !value || !canApprove) throw Error();
      const result = await client.approvePush({
        comparisonId: data.id,
        token: value,
        confirmSourceWrite: true,
      });
      if (
        result.pageId !== page.id ||
        canonical(result.sourcePageId) !== target
      )
        throw Error();
      return () => setApproval(result);
    });
  const review = () =>
    run('Preparing preview…', async () => {
      if (!data || !editable || !selections.length || needsApproval)
        throw Error();
      const result = await client.preview({
        comparisonId: data.id,
        selections,
        ...(pushing && approval && { pushApprovalId: approval.id }),
      });
      if (
        result.comparisonId !== data.id ||
        result.changes.length !== selections.length
      )
        throw Error();
      const pending = [...selections];
      for (const { selection: s } of result.changes) {
        const i = pending.findIndex(
          (v) =>
            v.mode === s.mode &&
            v.direction === s.direction &&
            v.pairId === s.pairId &&
            v.sourceSlotId === s.sourceSlotId &&
            v.sourceOutlineId === s.sourceOutlineId
        );
        if (i < 0) throw Error();
        pending.splice(i, 1);
      }
      return () => {
        clearPreview();
        setPreview(result);
        start();
      };
    });
  const external = !!preview?.requiresExternalRaceAcknowledgement || pushing;
  const ready =
    !!preview?.canApply &&
    !!preview.changes.length &&
    editable &&
    !previewExpired &&
    !needsApproval &&
    (!preview.requiresPushApproval || (!!approval && !approvalExpired)) &&
    confirmed &&
    (!external || race);
  const apply = () =>
    run('Applying changes…', async () => {
      const request = sequence.current;
      if (!ready || !preview || !data) throw Error();
      const current = await client.state();
      if (
        current.localPending ||
        !current.canEdit ||
        !current.canCompare ||
        current.binding?.id !== data.binding.id ||
        current.binding.version !== data.binding.version ||
        current.binding.connectionId !== connectionId ||
        canonical(current.binding.sourcePageId) !== target ||
        current.binding.pageId !== page.id ||
        Date.parse(preview.expiresAt) <= Date.now() ||
        Date.parse(data.expiresAt) <= Date.now() ||
        (pushing &&
          (!approval || Date.parse(approval.expiresAt) <= Date.now())) ||
        (pushing && !current.canApprovePush)
      ) {
        return () => {
          setState(current);
          show();
          setError('Access, source or sync status changed. Compare again.');
        };
      }
      if (sequence.current !== request) throw Error();
      const result = await client.apply({
        previewId: preview.id,
        confirm: true,
        acknowledgeDifferences: confirmed,
        acknowledgeExternalRace: race,
      });
      return () => {
        show();
        inspect(result);
      };
    });

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !applying) onClose();
      }}
    >
      <DialogContent
        showCloseButton={!applying}
        className="flex max-h-[90dvh] flex-col gap-3 overflow-hidden p-4 sm:max-w-4xl sm:p-6"
      >
        <DialogHeader className="min-w-0 shrink-0 pr-7 text-left">
          <DialogTitle>Compare with Notion</DialogTitle>
          <DialogDescription className="truncate">
            {page.name}
          </DialogDescription>
        </DialogHeader>
        <div
          ref={body}
          tabIndex={-1}
          className="min-h-0 overflow-y-auto px-1 py-1 text-sm [overflow-wrap:anywhere]"
        >
          {!state && !error && <p role="status">Loading connections…</p>}

          {!data && unknownPreview && (
            <section className="mb-3 space-y-2 rounded-md border p-3">
              <p>
                Waiting for a confirmed result for preview {unknownPreview}.
                Check again without resending the changes.
              </p>
              <Button
                size="sm"
                variant="outline"
                disabled={!!busy}
                onClick={() =>
                  run('Checking transfer history…', async () => {
                    const snapshot = await client.state();
                    return () => restore(snapshot, unknownPreview);
                  })
                }
              >
                Check transfer history
              </Button>
            </section>
          )}
          {!data && !operation && recent.length > 0 && (
            <section className="mb-3 space-y-2 rounded-md border p-3">
              <h3 className="font-semibold">Recent transfers</h3>
              {recent.map((op) => (
                <button
                  type="button"
                  key={op.id}
                  disabled={!!busy}
                  className="block w-full rounded-md p-2 text-left hover:bg-muted focus-visible:outline-ring"
                  onClick={() => {
                    setError('');
                    setOperation(op);
                    start();
                  }}
                >
                  <span className="block font-medium">
                    {op.status} · {op.completed} of {op.total}
                  </span>
                  <span className="block text-xs text-muted-foreground">
                    View transfer {op.id}
                  </span>
                </button>
              ))}
            </section>
          )}
          {state?.canCompare && !data && !operation && (
            <>
              <fieldset
                disabled={!!busy}
                className="grid min-w-0 gap-3 sm:grid-cols-[2fr_3fr]"
              >
                <label className="min-w-0 font-medium">
                  Notion connection
                  <select
                    className="mt-1 block h-9 w-full rounded-md border border-input bg-background px-2"
                    value={connectionId}
                    onChange={(e) => setConnectionId(e.target.value)}
                  >
                    <option value="">Choose a connection</option>
                    {connections.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="min-w-0 font-medium">
                  Notion page URL
                  <Input
                    className="mt-1"
                    value={source}
                    onChange={(e) => setSource(e.target.value)}
                    placeholder="Notion URL or page ID"
                  />
                </label>
              </fieldset>
              {state.candidates.length > 1 && (
                <div className="mt-2">
                  Imported sources
                  {state.candidates.map((c) => (
                    <button
                      type="button"
                      key={c.id}
                      disabled={!!busy}
                      className="block text-left underline"
                      onClick={() => setSource(sourceUrl(c.url) ?? '')}
                    >
                      {sourceUrl(c.url)}
                    </button>
                  ))}
                </div>
              )}
              {!connection && connections.length === 0 && (
                <p role="status">
                  No available connection. Ask a workspace administrator to
                  check Notion connections.
                </p>
              )}
              {source && !target && (
                <p role="alert">Enter a valid Notion page URL or ID.</p>
              )}
              <p className="mt-3 text-muted-foreground">
                {linked
                  ? 'Compare both pages without changing their text.'
                  : 'Check the source before saving this link. Linking does not change either page’s text.'}
              </p>
              {target && <div className="mt-1">{target}</div>}
            </>
          )}
          {data && (
            <fieldset disabled={!!busy || discard} className="min-w-0">
              <h3 className="font-semibold">
                {preview ? 'Review changes' : 'Choose changes'}
              </h3>
              <div className="my-2">
                {connection?.name} · {data.notion.title}
                <div className="text-xs text-muted-foreground">{target}</div>
              </div>
              {stale || previewExpired ? (
                <p role="alert">
                  This comparison expired. Refresh before applying.
                </p>
              ) : state?.localPending ? (
                <p role="alert">Wait for local edits to sync, then refresh.</p>
              ) : !data.local.complete || !data.notion.complete ? (
                <p role="alert">Incomplete page. Refresh to make changes.</p>
              ) : null}
              {!preview ? (
                <>
                  <p>
                    {editable
                      ? 'Only selected blocks will change. Pull updates Tsuzunowa. Push updates Notion.'
                      : 'Read-only comparison'}
                  </p>
                  <Comparison
                    data={data}
                    selections={selections}
                    change={change}
                    canEdit={editable}
                    canPush={canApprove}
                    pair={(a, b) =>
                      run('Pairing blocks…', async () => {
                        const result = await client.pair({
                          comparisonId: data.id,
                          localSlotId: a,
                          notionSlotId: b,
                        });
                        return checkBinding(result);
                      })
                    }
                    baseline={(id) =>
                      run('Saving baseline…', async () => {
                        const result = await client.baseline({
                          comparisonId: data.id,
                          pairIds: [id],
                          confirm: true,
                        });
                        return checkBinding(result);
                      })
                    }
                  />
                  {canApprove && needsApproval && (
                    <section className="mt-3 space-y-2 rounded-md border p-3">
                      <h4 className="font-medium">
                        Approve Push to {data.notion.title}
                      </h4>
                      <p>
                        {connection?.name} · {target}
                      </p>
                      <p>
                        Use your own write token for this page only. Approval
                        lasts 15 minutes. The shared read connection stays
                        unchanged.
                      </p>
                      <label>
                        Notion write token
                        <Input
                          type="password"
                          ref={token}
                          autoComplete="off"
                          spellCheck={false}
                        />
                      </label>
                      <Button size="sm" variant="outline" onClick={approve}>
                        Authorize writes to this page
                      </Button>
                    </section>
                  )}
                  {approval && !approvalExpired && (
                    <p role="status">
                      Push approved · {approval.workspaceName} · until{' '}
                      {new Date(approval.expiresAt).toLocaleTimeString()}
                    </p>
                  )}
                </>
              ) : (
                <>
                  {preview.changes.map((c, i) => {
                    const pull = c.selection.direction === 'pull';
                    const destination = pull ? 'Tsuzunowa' : 'Notion';
                    return (
                      <section
                        key={c.id}
                        className="mb-3 rounded-lg border p-3"
                      >
                        <h4 className="mb-2 font-semibold">
                          {i + 1}.{' '}
                          {c.selection.mode === 'append'
                            ? 'Append to'
                            : 'Update'}{' '}
                          {destination}
                        </h4>
                        <div className="grid gap-3 sm:grid-cols-2">
                          <NotionPageText
                            label={destination + ' before'}
                            text={c.before}
                            other={c.after}
                          />
                          <NotionPageText
                            label={destination + ' after'}
                            text={c.after}
                            other={c.before}
                          />
                        </div>
                        <Differences items={c.differences} />
                      </section>
                    );
                  })}
                  <Differences items={preview.differences} />
                  {preview.blockedReason && (
                    <p role="alert">{preview.blockedReason}</p>
                  )}
                  {needsApproval && (
                    <p role="alert">Go back to renew Push approval.</p>
                  )}
                  {external && (
                    <label className="my-3 flex items-start gap-2">
                      <input
                        type="checkbox"
                        className="mt-1"
                        checked={race}
                        onChange={(e) => setRace(e.target.checked)}
                      />
                      I understand that another Notion edit between the final
                      check and write could be overwritten.
                    </label>
                  )}
                  <label className="flex items-start gap-2 rounded-md bg-muted p-3">
                    <input
                      type="checkbox"
                      className="mt-1"
                      checked={confirmed}
                      onChange={(e) => setConfirmed(e.target.checked)}
                    />
                    I checked the destinations, new content and conversion notes
                    for all {preview.changes.length} selected changes.
                  </label>
                </>
              )}
            </fieldset>
          )}
          {operation && (
            <section className="space-y-2">
              <h3 role="status" className="font-medium">
                {operation.status} · {operation.completed} of {operation.total}
              </h3>
              <p className="text-xs text-muted-foreground">
                Transfer {operation.id}
              </p>
              <p>{operation.message}</p>
              <Button
                size="sm"
                variant="ghost"
                disabled={!!busy}
                onClick={() => {
                  setOperation(undefined);
                  setError('');
                  start();
                }}
              >
                Back to transfers
              </Button>
              {operation.status === 'uncertain' && (
                <p>
                  Inspect the result before making another change. Do not repeat
                  a write until you know its outcome.
                </p>
              )}
              {operation.retryAt && (
                <p>
                  Retry after {new Date(operation.retryAt).toLocaleString()}
                </p>
              )}
              <Differences items={operation.differences} />
              <div className="flex flex-wrap gap-2">
                {operation.status !== 'completed' && (
                  <Button
                    variant="outline"
                    disabled={!!busy}
                    onClick={() =>
                      run('Checking status…', async () => {
                        const result = await client.operation(operation.id);
                        if (result.id !== operation.id) throw Error();
                        return () => inspect(result);
                      })
                    }
                  >
                    Check status
                  </Button>
                )}
                {['uncertain', 'partially-applied'].includes(
                  operation.status
                ) && (
                  <Button
                    variant="outline"
                    disabled={!!busy}
                    onClick={() =>
                      run('Checking both pages…', async () => {
                        const result = await client.reconcile({
                          operationId: operation.id,
                        });
                        if (result.id !== operation.id) throw Error();
                        return () => inspect(result);
                      })
                    }
                  >
                    Inspect result
                  </Button>
                )}
              </div>
            </section>
          )}
        </div>
        {discard && (
          <div role="alert" className="text-sm">
            Discard your choices and edited text?
            <div className="mt-1 flex gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={() => setDiscard(false)}
              >
                Keep editing
              </Button>
              <Button size="sm" disabled={!!busy} onClick={refresh}>
                Discard changes
              </Button>
            </div>
          </div>
        )}
        {busy && (
          <p role="status" className="text-sm">
            {busy}
          </p>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2 border-t pt-3">
          {!data ? (
            <>
              <Button variant="outline" disabled={!!busy} onClick={onClose}>
                Close
              </Button>
              <Button
                disabled={
                  !state?.canCompare ||
                  (!!operation &&
                    ['running', 'ready', 'waiting'].includes(
                      operation.status
                    )) ||
                  !target ||
                  !connection ||
                  !!busy ||
                  (!linked && !state.canEdit)
                }
                onClick={compare}
              >
                {operation
                  ? 'Compare again'
                  : linked
                    ? 'Compare pages'
                    : 'Link and compare'}
              </Button>
            </>
          ) : preview ? (
            <>
              <Button
                variant="outline"
                disabled={!!busy}
                onClick={() => {
                  clearPreview();
                  start();
                }}
              >
                Back
              </Button>
              <Button disabled={!ready || !!busy} onClick={apply}>
                Apply changes
              </Button>
            </>
          ) : (
            <>
              <Button
                variant="outline"
                size="sm"
                disabled={!!busy || !!discard || !!selections.length}
                onClick={() => show()}
              >
                Source
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={!!busy || !!discard}
                onClick={refresh}
              >
                Refresh
              </Button>
              <Button
                size="sm"
                disabled={
                  !editable ||
                  !selections.length ||
                  needsApproval ||
                  !!busy ||
                  !!discard
                }
                onClick={review}
              >
                Preview ({selections.length})
              </Button>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
