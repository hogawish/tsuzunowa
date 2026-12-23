import { useEffect, useRef, useState } from 'react';

import type { LocalPageNode } from '@colanode/client/types';
import {
  parseNotionSourceUrl,
  type NotionConnection,
  type NotionPageTransferApi,
  type NotionPageTransferState,
  type NotionPageComparison,
  type NotionPageOutline,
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

import {
  Comparison,
  Differences,
  type PickRegion,
} from './notion-page-comparison';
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
function findRegion(
  nodes: NotionPageOutline[],
  id: string
): NotionPageOutline | undefined {
  for (const node of nodes) {
    if (node.id === id) return node;
    const match = findRegion(node.children, id);
    if (match) return match;
  }
}

type AccessState = NotionPageTransferState & {
  pendingTransfer?: Pick<NotionPageOperation, 'id' | 'status'> & {
    canClose: boolean;
  };
};
type RecoveryApi = NotionPageTransferApi & {
  closePending?: (input: {
    operationId: string;
    confirmUnverified: true;
  }) => Promise<AccessState>;
};
function pendingApproval(state?: AccessState) {
  return state?.requiresSourceApproval && state.canEdit
    ? state.pendingTransfer
    : undefined;
}
function canSubmit(state?: AccessState) {
  return mayLink(state) && !pendingApproval(state);
}
function mayCompare(s?: AccessState) {
  return !!s?.canCompare && !s.requiresSourceApproval;
}
function mayLink(s?: AccessState) {
  return s?.canLink === true && s.canEdit;
}

export function NotionPageDialog({
  page,
  onClose,
  api,
}: {
  page: LocalPageNode;
  onClose: () => void;
  api: RecoveryApi;
}) {
  const { userId } = useWorkspace();
  const [client] = useState(() => api);
  const [state, setState] = useState<AccessState>();
  const pending = pendingApproval(state);
  const [consent, setConsent] = useState<typeof pending>();
  const [mustRefresh, setMustRefresh] = useState(false);
  const [replacement, setReplacement] = useState<AccessState>();
  const [connections, setConnections] = useState<NotionConnection[]>([]);
  const [connectionId, setConnectionId] = useState('');
  const [source, setSource] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [data, setData] = useState<NotionPageComparison>();
  const [selection, change] = useState<PickRegion>();
  const [placing, setPlacing] = useState(false);
  const [preview, setPreview] = useState<NotionPagePreview>();
  const [operation, setOperation] = useState<NotionPageOperation>();
  // The dialog remounts per account/workspace/actor/page. A new inspection
  // or leaving this operation invalidates any previous acknowledgement.
  const [observed, setObserved] = useState<{
    operation: NotionPageOperation;
    confirmed: boolean;
  }>();
  const [unknownPreview, setUnknownPreview] = useState<string>();
  const recent =
    state && mayCompare(state) ? (state.recentOperations ?? []) : [];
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
  const [discard, setDiscard] = useState<null | {
    next?: PickRegion;
    close?: boolean;
  }>(null);
  const token = useRef<HTMLInputElement>(null);
  const sequence = useRef(0),
    lock = useRef(false);
  const body = useRef<HTMLDivElement>(null);
  const target = sourceUrl(source);
  const connection = connections.find((c) => c.id === connectionId);
  const binding = mayCompare(state) ? state?.binding : null;
  const linked =
    !!binding &&
    binding.connectionId === connectionId &&
    canonical(binding.sourcePageId) === target;
  const pushing = selection?.side === 'local';
  const direction = pushing ? 'push' : 'pull';
  const destination = pushing ? 'Notion' : 'Tsuzunowa';
  const picked =
    data && selection && placing
      ? findRegion(data[selection.side].outline, selection.from.id)
      : undefined;
  const placed =
    !!selection && (!!selection.to || selection.placement === 'end');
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
    setObserved(undefined);
    setOperation(undefined);
    change(undefined);
    setPlacing(false);
    setDiscard(null);
    start();
  };
  const resetAccess = (next: AccessState) => {
    show();
    setUnknownPreview(undefined);
    setState(undefined);
    setConnections([]);
    setConnectionId('');
    setSource('');
    setError('Comparison access changed.');
    setConsent(undefined);
    setMustRefresh(false);
    setReplacement({ ...next });
  };
  useEffect(() => {
    const id = ++sequence.current;
    void Promise.all([
      replacement ?? client.state(),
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
        if (!mayCompare(s) && !mayLink(s)) throw Error();
        setState(
          mayCompare(s) ? s : { ...s, binding: null, recentOperations: [] }
        );
        if (replacement) setError('');
        if (!r?.success) {
          setError(
            mayCompare(s)
              ? 'Connections unavailable. You can still check recent transfers.'
              : 'Connections unavailable. Reopen to try again.'
          );
          return;
        }
        setConnections(
          (r.output.connections ?? []).filter(
            (c) => c.enabled && !c.credentialsUnavailable && !c.restricted
          )
        );
        if (mayCompare(s) && s.binding) {
          setConnectionId(s.binding.connectionId);
          setSource(canonical(s.binding.sourcePageId) ?? '');
        } else if (
          !(s as AccessState).requiresSourceApproval &&
          s.candidates.length === 1
        )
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
  }, [client, userId, replacement]);
  // Only restore an exact match. A concurrent transfer may be newer.
  const restore = (snapshot: NotionPageTransferState, previewId: string) => {
    if (
      !mayCompare(snapshot) ||
      snapshot.binding?.id !== binding?.id ||
      snapshot.binding?.version !== binding?.version
    ) {
      resetAccess(snapshot);
      return;
    }
    setState(snapshot);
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
    setObserved(undefined);
    setConsent(undefined);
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
        } else if (mayCompare(state)) {
          const snapshot = await client.state().catch(() => null);
          if (
            id === sequence.current &&
            snapshot &&
            (!mayCompare(snapshot) ||
              snapshot.binding?.id !== binding?.id ||
              snapshot.binding?.version !== binding?.version)
          )
            resetAccess(snapshot);
        }
      }
    } finally {
      lock.current = false;
      if (id === sequence.current) setBusy('');
    }
  };
  const closePending = () =>
    run('Closing unverified transfer…', async () => {
      if (
        !pending?.canClose ||
        consent !== pending ||
        mustRefresh ||
        !client.closePending
      )
        throw Error();
      // A lost response must be resolved by a fresh state read before another attempt.
      setMustRefresh(true);
      const next = await client.closePending({
        operationId: pending.id,
        confirmUnverified: true,
      });
      return () => resetAccess(next);
    });
  const compare = () =>
    run('Comparing pages…', async () => {
      if (
        !target ||
        !connection ||
        !(linked ? mayCompare(state) : canSubmit(state))
      )
        throw Error();
      const request = sequence.current;
      const current = linked
        ? await client.state()
        : await client.link({ connectionId, source: target, confirm: true });
      if (
        !mayCompare(current) ||
        (linked &&
          (current.binding?.id !== binding?.id ||
            current.binding?.version !== binding?.version))
      )
        return () => resetAccess(current);
      if (
        current.binding?.pageId !== page.id ||
        current.binding.connectionId !== connectionId ||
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
  const selectRegion = (next?: PickRegion) => {
    if (
      selection?.editedText !== undefined &&
      (selection.from.id !== next?.from.id || selection.side !== next?.side)
    ) {
      setDiscard({ next });
      return;
    }
    if (selection?.editedText !== undefined && next)
      change({ ...next, editedText: selection.editedText });
    else change(next);
  };
  const editable =
    !!state?.canEdit &&
    !state.localPending &&
    !stale &&
    !!data?.local.complete &&
    !!data.notion.complete &&
    !data.page.truncated &&
    data.page.status !== 'unavailable';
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
      if (
        !data ||
        !editable ||
        !selection ||
        !placed ||
        needsApproval ||
        !placing
      )
        throw Error();
      const sourceOutlineId = selection.from.id;
      const targetOutlineId = selection.to?.id;
      const { placement, editedText } = selection;
      const result = await client.preview({
        comparisonId: data.id,
        direction,
        sourceOutlineId,
        ...(targetOutlineId && { targetOutlineId }),
        placement,
        ...(editedText !== undefined && { editedText }),
        ...(pushing && approval && { pushApprovalId: approval.id }),
      });
      if (
        result.comparisonId !== data.id ||
        result.direction !== direction ||
        !('sourceOutlineId' in result) ||
        result.sourceOutlineId !== sourceOutlineId ||
        ('targetOutlineId' in result ? result.targetOutlineId : undefined) !==
          targetOutlineId ||
        !('placement' in result) ||
        result.placement !== placement ||
        result.changes.some((c) => c.selection.direction !== direction)
      )
        throw Error();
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
        !mayCompare(current) ||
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
          if (
            !mayCompare(current) ||
            current.binding?.id !== data.binding.id ||
            current.binding.version !== data.binding.version
          ) {
            resetAccess(current);
            return;
          }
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
        if (!open && !applying) {
          if (selection?.editedText !== undefined) setDiscard({ close: true });
          else onClose();
        }
      }}
    >
      <DialogContent
        showCloseButton={!applying}
        className={
          'flex max-h-[92dvh] flex-col gap-2 overflow-hidden p-3 sm:p-5 ' +
          (data ? 'sm:max-w-[min(94vw,80rem)]' : 'sm:max-w-3xl')
        }
      >
        <DialogHeader className="min-w-0 shrink-0 pr-7 text-left">
          <DialogTitle>Compare with Notion</DialogTitle>
          <DialogDescription className="flex min-w-0 gap-2">
            <span className="truncate">
              {page.name}
              {data && <> · {connection?.name}</>}
            </span>
            {data && (
              <>
                <a
                  href={canonical(data.binding.sourcePageId)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="shrink-0 underline"
                >
                  Open in Notion
                </a>
              </>
            )}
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
          {state &&
            (mayCompare(state) || mayLink(state)) &&
            !data &&
            !operation && (
              <>
                {state.requiresSourceApproval && (
                  <div className="mb-3 rounded-md bg-muted p-3">
                    <h3 className="font-semibold">
                      Approve the Notion source again
                    </h3>
                    <p>
                      Choose a connection and confirm the source page before
                      comparing. Previous transfers are hidden.
                    </p>
                  </div>
                )}
                {pending && (
                  <section className="mb-3 space-y-3 rounded-md border p-3">
                    <h3 className="font-semibold">
                      Previous transfer unresolved
                    </h3>
                    <p>
                      The result in Notion could not be verified. Closing this
                      transfer won’t mark it successful, resend changes or undo
                      them.
                    </p>
                    {!pending.canClose && (
                      <p role="status">
                        The transfer may still be running. Wait and check again
                        before closing or approving a source.
                      </p>
                    )}
                    {mustRefresh && !busy && (
                      <p role="status">
                        Check again to see whether the transfer closed.
                      </p>
                    )}
                    <label className="flex items-start gap-2">
                      <input
                        type="checkbox"
                        className="mt-1"
                        disabled={
                          !pending.canClose ||
                          mustRefresh ||
                          !!busy ||
                          !client.closePending
                        }
                        checked={consent === pending}
                        onChange={(e) =>
                          setConsent(e.target.checked ? pending : undefined)
                        }
                      />
                      I understand the outcome is unknown and want to close this
                      transfer without checking it.
                    </label>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!!busy}
                        onClick={() =>
                          run('Checking transfer…', async () => {
                            const snapshot = await client.state();
                            return () => resetAccess(snapshot);
                          })
                        }
                      >
                        Check again
                      </Button>
                      <Button
                        size="sm"
                        className="h-auto min-h-9 whitespace-normal py-2"
                        disabled={
                          !!busy ||
                          mustRefresh ||
                          !pending.canClose ||
                          consent !== pending ||
                          !client.closePending
                        }
                        onClick={closePending}
                      >
                        Close without checking result
                      </Button>
                    </div>
                  </section>
                )}
                <fieldset
                  disabled={!!busy || !mayLink(state)}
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
                {mayLink(state) &&
                  state.candidates.length >
                    (state.requiresSourceApproval ? 0 : 1) && (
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
            <fieldset disabled={!!busy || !!discard} className="min-w-0">
              {preview && <h3 className="font-semibold">Review changes</h3>}
              {stale || previewExpired ? (
                <p role="alert">
                  This comparison expired. Refresh before applying.
                </p>
              ) : state?.localPending ? (
                <p role="alert">Wait for local edits to sync, then refresh.</p>
              ) : !data.local.complete ||
                !data.notion.complete ||
                data.page.truncated ? (
                <p role="alert">Incomplete page. Refresh to make changes.</p>
              ) : null}
              {!placing ? (
                <Comparison
                  key={data.id}
                  data={data}
                  selection={selection}
                  change={selectRegion}
                  canEdit={editable}
                  canPush={canApprove}
                />
              ) : !preview ? (
                <>
                  {selection && (
                    <>
                      <h3 className="text-lg font-semibold">
                        {pushing ? 'Push to Notion' : 'Pull into Tsuzunowa'}
                      </h3>
                      <p>
                        Copy from {pushing ? 'Tsuzunowa' : 'Notion'}. The
                        original stays in place.
                      </p>
                      <div className="my-3 grid gap-3 sm:grid-cols-2">
                        <NotionPageText
                          label="Source"
                          text={selection.from.text}
                          other={selection.from.text}
                        />
                        <NotionPageText
                          label={destination + ' · ' + selection.placement}
                          text={selection.to?.text ?? 'End of page'}
                          other={selection.to?.text ?? 'End of page'}
                        />
                      </div>
                      {picked?.slotId && !picked.children.length ? (
                        <label className="block">
                          Text to copy
                          <textarea
                            className="mt-1 block min-h-28 w-full rounded-md border bg-background p-2"
                            value={selection.editedText ?? selection.from.text}
                            onChange={(e) =>
                              change({
                                ...selection,
                                editedText:
                                  e.target.value === selection.from.text
                                    ? undefined
                                    : e.target.value,
                              })
                            }
                          />
                          <span className="text-xs text-muted-foreground">
                            Edited text will be plain text.
                          </span>
                        </label>
                      ) : (
                        <p>Includes nested content. Check the full preview.</p>
                      )}
                    </>
                  )}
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
                  <p className="my-2 font-medium">
                    {destination} · {selection?.placement} ·{' '}
                    {pushing ? target : page.name}
                  </p>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <NotionPageText
                      label={destination + ' before'}
                      text={preview.beforeText}
                      other={preview.afterText}
                    />
                    <NotionPageText
                      label={destination + ' after'}
                      text={preview.afterText}
                      other={preview.beforeText}
                    />
                  </div>
                  <Differences
                    items={[
                      ...preview.differences,
                      ...preview.changes.flatMap((c) => c.differences),
                    ]}
                  />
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
                    I checked the destination, content and conversion notes for
                    this change to {destination}.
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
                  setObserved(undefined);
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
                {!['completed', 'closed'].includes(operation.status) && (
                  <Button
                    variant="outline"
                    disabled={!!busy}
                    onClick={() =>
                      run('Checking status…', async () => {
                        const result = await client.operation(operation.id);
                        if (
                          result.id !== operation.id ||
                          result.previewId !== operation.previewId
                        )
                          throw Error();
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
                        if (
                          result.id !== operation.id ||
                          result.previewId !== operation.previewId
                        )
                          throw Error();
                        return () => {
                          inspect(result);
                          if (
                            ['uncertain', 'partially-applied'].includes(
                              result.status
                            )
                          )
                            setObserved({
                              operation: result,
                              confirmed: false,
                            });
                        };
                      })
                    }
                  >
                    Inspect result
                  </Button>
                )}
              </div>
              {observed?.operation === operation && (
                <fieldset
                  disabled={!!busy}
                  className="space-y-3 rounded-md border p-3"
                >
                  <legend className="px-1 font-medium">
                    Result still unresolved
                  </legend>
                  <p>
                    Closing keeps the transfer history and confirmed progress.
                    It won’t undo or resend changes, or mark unverified steps as
                    successful.
                  </p>
                  <label className="flex items-start gap-2">
                    <input
                      className="mt-1"
                      type="checkbox"
                      checked={observed.confirmed}
                      onChange={(e) =>
                        setObserved({ operation, confirmed: e.target.checked })
                      }
                    />
                    I checked the current contents of both pages and want to
                    close this transfer.
                  </label>
                  <Button
                    variant="outline"
                    disabled={!observed.confirmed || !!busy}
                    onClick={() => {
                      if (!observed.confirmed) return;
                      void run('Closing transfer…', async () => {
                        const result = await client.reconcile({
                          operationId: operation.id,
                          confirmObserved: true,
                        });
                        if (
                          result.id !== operation.id ||
                          result.previewId !== operation.previewId
                        )
                          throw Error();
                        return () => inspect(result);
                      });
                    }}
                  >
                    Close transfer
                  </Button>
                </fieldset>
              )}
              {['closed'].includes(operation.status) && (
                <p>
                  Transfer closed. Compare again and preview any new changes
                  before applying them.
                </p>
              )}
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
                onClick={() => setDiscard(null)}
              >
                Keep editing
              </Button>
              <Button
                size="sm"
                disabled={!!busy}
                onClick={() => {
                  if (discard.close) onClose();
                  else change(discard.next);
                  setDiscard(null);
                }}
              >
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
                  !(linked ? mayCompare(state) : canSubmit(state)) ||
                  (!!operation &&
                    ['running', 'ready', 'waiting'].includes(
                      operation.status
                    )) ||
                  !target ||
                  !connection ||
                  !!busy
                }
                onClick={compare}
              >
                {operation
                  ? 'Compare again'
                  : linked
                    ? 'Compare pages'
                    : state?.requiresSourceApproval
                      ? 'Approve and compare'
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
              <Button disabled={!ready || !!busy || !!discard} onClick={apply}>
                Apply changes
              </Button>
            </>
          ) : placing ? (
            <>
              <Button
                size="sm"
                variant="outline"
                disabled={!!busy}
                onClick={() => {
                  setPlacing(false);
                  start();
                }}
              >
                Back to pages
              </Button>
              <Button
                size="sm"
                disabled={
                  !editable || !placed || needsApproval || !!busy || !!discard
                }
                onClick={review}
              >
                Preview
              </Button>
            </>
          ) : (
            <fieldset
              disabled={!!busy || !!discard}
              className="flex w-full min-w-0 flex-wrap items-center justify-end gap-2"
            >
              {!selection ? (
                <>
                  <Button variant="ghost" size="sm" onClick={() => show()}>
                    Source
                  </Button>
                  <Button variant="outline" size="sm" onClick={onClose}>
                    Return to Tsuzunowa
                  </Button>
                  <Button variant="outline" size="sm" onClick={compare}>
                    Refresh
                  </Button>
                </>
              ) : (
                <>
                  <span className="mr-auto max-w-56 truncate text-sm font-medium">
                    {pushing ? 'Push' : 'Pull'} → {destination} ·{' '}
                    {selection.from.text}
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => selectRegion(undefined)}
                  >
                    Clear
                  </Button>
                  <select
                    aria-label="Placement"
                    className="h-8 rounded-md border bg-background px-1 text-sm"
                    value={placed ? selection.placement : ''}
                    onChange={(e) => {
                      const placement = e.target
                        .value as PickRegion['placement'];
                      change({
                        ...selection,
                        placement,
                        to: placement === 'end' ? undefined : selection.to,
                      });
                    }}
                  >
                    {!selection.to && (
                      <option value="" disabled>
                        Choose a destination
                      </option>
                    )}
                    {selection.to && (
                      <>
                        <option value="replace">Replace text</option>
                        <option value="before">Insert before</option>
                        <option value="after">Insert after</option>
                      </>
                    )}
                    <option value="end">At page end</option>
                  </select>
                  <Button
                    size="sm"
                    disabled={!editable || !placed}
                    onClick={() => {
                      setPlacing(true);
                      start();
                    }}
                  >
                    Continue
                  </Button>
                </>
              )}
            </fieldset>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
