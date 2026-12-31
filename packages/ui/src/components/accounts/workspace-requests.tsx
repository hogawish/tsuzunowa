import { useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';

import { buildQueryKey } from '@colanode/client/queries';
import {
  formatBytes,
  type AdministeredWorkspaceRequest,
  type WorkspaceRequestState,
} from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import { Input } from '@colanode/ui/components/ui/input';
import { useMutation } from '@colanode/ui/hooks/use-mutation';
import { useQuery } from '@colanode/ui/hooks/use-query';

type Decision =
  | { action: 'approve' }
  | { action: 'return' | 'revoke'; reason: string };

const states: Record<WorkspaceRequestState, string> = {
  waiting: 'Waiting',
  returned: 'Returned',
  approved: 'Approved',
  expired: 'Approved, not used in time',
  moving: 'Moving in',
  done: 'Approved',
  withdrawn: 'Withdrawn',
  revoked: 'Approval taken back',
};

const nameOf = (person: { id: string; name: string | null }) =>
  person.name ?? person.id;
const at = (time: string) => new Date(time).toLocaleString();

const Contents = ({ request }: { request: AdministeredWorkspaceRequest }) => {
  const { contents, allowed } = request;
  if (!contents) return null;
  const number = (value: number) => value.toLocaleString('en');
  return (
    <p className="text-sm text-muted-foreground">
      On a device now: {number(contents.items)} pages and rows,{' '}
      {number(contents.files)} attachments ({formatBytes(contents.bytes)})
      {allowed &&
        ` · up to ${number(allowed.items)} pages and rows and ${formatBytes(allowed.bytes)} may be moved in`}
    </p>
  );
};

/** Sends a request back, or takes an approval back. Both need a reason. */
const ReasonForm = ({
  label,
  isPending,
  onSend,
  onClose,
}: {
  label: string;
  isPending: boolean;
  onSend: (reason: string) => void;
  onClose: () => void;
}) => {
  const id = useId();
  const [reason, setReason] = useState('');
  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        onSend(reason.trim());
      }}
    >
      <label htmlFor={id} className="text-sm font-medium">
        Reason, shown to the person who asked
      </label>
      <Input
        id={id}
        autoFocus
        value={reason}
        maxLength={1000}
        disabled={isPending}
        onChange={(event) => setReason(event.target.value)}
      />
      <div className="flex gap-2">
        <Button
          type="submit"
          size="sm"
          disabled={isPending || reason.trim() === ''}
        >
          {label}
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </form>
  );
};

/** Requests for a workspace that wait for a server administrator. */
export const WorkspaceRequests = ({ accountId }: { accountId: string }) => {
  const [after, setAfter] = useState<string>();
  const [historyAfter, setHistoryAfter] = useState<string>();
  const [explaining, setExplaining] = useState<string>();
  const [error, setError] = useState<string>();
  const client = useQueryClient();
  const { mutate, isPending } = useMutation();
  const base = {
    type: 'workspace.requests',
    accountId,
    list: 'waiting',
  } as const;
  const waiting = useQuery(after ? { ...base, after } : base, {
    retry: false,
    refetchInterval: 30_000,
    gcTime: 0,
  });
  const history = useQuery(
    {
      type: 'workspace.requests',
      accountId,
      list: 'history',
      after: historyAfter,
    },
    { retry: false, gcTime: 0 }
  );
  const page = waiting.data;
  // Servers where nobody has to ask show nothing of this.
  if (page && !page.enabled) return null;
  if (!page && !waiting.isError) return null;

  const decide = (requestId: string, decision: Decision) => {
    setError(undefined);
    const refresh = () => {
      // The number in the sidebar is the same query.
      void client.invalidateQueries({ queryKey: [buildQueryKey(base)] });
      void waiting.refetch();
      void history.refetch();
    };
    void mutate({
      input: {
        type: 'workspace.request.decide',
        accountId,
        requestId,
        ...decision,
      },
      onSuccess: () => {
        setExplaining(undefined);
        refresh();
      },
      onError: ({ message }) => {
        setError(message);
        refresh();
      },
    });
  };

  return (
    <section className="space-y-4">
      <h3 className="text-xl font-semibold">Workspace requests</h3>
      {waiting.isError && (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert">Could not load the requests.</p>
          <Button variant="outline" onClick={() => void waiting.refetch()}>
            Retry
          </Button>
        </div>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {page?.items.length === 0 && (
        <p className="text-sm text-muted-foreground">Nothing is waiting.</p>
      )}
      {page?.items.map((request) => (
        <article
          key={request.id}
          aria-label={request.name}
          className="space-y-2 rounded border p-3"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 break-words">
              <p className="font-medium">{request.name}</p>
              <p className="text-sm">{request.purpose}</p>
              <p className="text-sm text-muted-foreground">
                {nameOf(request.account)} · {request.account.email} ·{' '}
                {at(request.createdAt)}
              </p>
              <Contents request={request} />
            </div>
            {explaining !== request.id && (
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  disabled={isPending}
                  onClick={() => setExplaining(request.id)}
                >
                  Return
                </Button>
                <Button
                  disabled={isPending}
                  onClick={() => decide(request.id, { action: 'approve' })}
                >
                  Approve
                </Button>
              </div>
            )}
          </div>
          {explaining === request.id && (
            <ReasonForm
              label="Return"
              isPending={isPending}
              onSend={(reason) =>
                decide(request.id, { action: 'return', reason })
              }
              onClose={() => setExplaining(undefined)}
            />
          )}
        </article>
      ))}
      <Pages after={after} nextCursor={page?.nextCursor} onChange={setAfter} />
      {(history.isError || !!history.data?.items.length || historyAfter) && (
        <div className="space-y-2 border-t pt-4">
          <h4 className="font-semibold">Decided requests</h4>
          {history.isError && (
            <p role="alert">Could not load the decided requests.</p>
          )}
          <ul className="divide-y">
            {history.data?.items.map((request) => {
              const { decidedBy, decidedAt, endedBy, endedAt } = request;
              return (
                <li key={request.id} className="space-y-2 py-2 text-sm">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 break-words">
                      <p>
                        {request.name} · {nameOf(request.account)}
                      </p>
                      <p className="text-muted-foreground">
                        {states[request.state]}
                        {decidedBy &&
                          decidedAt &&
                          ` · decided by ${nameOf(decidedBy)} on ${at(decidedAt)}`}
                        {endedBy &&
                          endedAt &&
                          ` · ended by ${nameOf(endedBy)} on ${at(endedAt)}`}
                      </p>
                      {request.reason && <p>{request.reason}</p>}
                      <Contents request={request} />
                    </div>
                    {(request.state === 'approved' ||
                      request.state === 'moving') &&
                      explaining !== request.id && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={isPending}
                          onClick={() => setExplaining(request.id)}
                        >
                          {takeBack(request)}
                        </Button>
                      )}
                  </div>
                  {explaining === request.id && (
                    <ReasonForm
                      label={takeBack(request)}
                      isPending={isPending}
                      onSend={(reason) =>
                        decide(request.id, { action: 'revoke', reason })
                      }
                      onClose={() => setExplaining(undefined)}
                    />
                  )}
                </li>
              );
            })}
          </ul>
          <Pages
            after={historyAfter}
            nextCursor={history.data?.nextCursor}
            onChange={setHistoryAfter}
          />
        </div>
      )}
    </section>
  );
};

/** What has arrived of one that is moving in goes with the approval. */
const takeBack = ({ state }: AdministeredWorkspaceRequest) =>
  state === 'moving' ? 'Stop' : 'Take back';

const Pages = ({
  after,
  nextCursor,
  onChange,
}: {
  after?: string;
  nextCursor?: string | null;
  onChange: (after?: string) => void;
}) =>
  after || nextCursor ? (
    <div className="flex gap-2">
      {after && (
        <Button variant="outline" size="sm" onClick={() => onChange()}>
          First page
        </Button>
      )}
      {nextCursor && (
        <Button
          variant="outline"
          size="sm"
          onClick={() => onChange(nextCursor)}
        >
          Next page
        </Button>
      )}
    </div>
  ) : null;
