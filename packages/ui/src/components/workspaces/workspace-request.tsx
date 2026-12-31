import { eq, useLiveQuery } from '@tanstack/react-db';
import { useRouter } from '@tanstack/react-router';
import { type ReactNode, useId, useState } from 'react';

import {
  type WorkspaceRequest as Request,
  type WorkspaceRequestInput,
  workspaceRequestInputSchema,
} from '@colanode/core';
import { collections } from '@colanode/ui/collections';
import { Button } from '@colanode/ui/components/ui/button';
import { Input } from '@colanode/ui/components/ui/input';
import { useMutation } from '@colanode/ui/hooks/use-mutation';
import { useQuery } from '@colanode/ui/hooks/use-query';
import { describeContents } from '@colanode/ui/lib/transfer/messages';

type Contents = NonNullable<WorkspaceRequestInput['contents']>;

interface WorkspaceRequestProps {
  accountId: string;
  /** Leaves the form. Without it, there is no button for that. */
  onCancel?: () => void;
}

/**
 * What a person sees who cannot create a workspace on the server. Where the
 * server administrators decide who does, they can be asked for one here.
 */
export const WorkspaceRequest = ({
  accountId,
  onCancel,
}: WorkspaceRequestProps) => {
  const { data } = useQuery(
    { type: 'creation.capability', accountId, detail: true },
    { retry: false }
  );
  if (typeof data === 'object' && data.requestWorkspace)
    return <WorkspaceRequestForm accountId={accountId} onCancel={onCancel} />;
  return (
    <div className="space-y-4">
      <p>Contact your server administrator if you need a new workspace.</p>
      {onCancel && (
        <Button variant="outline" onClick={onCancel}>
          Cancel
        </Button>
      )}
    </div>
  );
};

/** Asks for a new workspace, and shows what was answered. */
export const WorkspaceRequestForm = ({
  accountId,
  onCancel,
  device,
}: WorkspaceRequestProps & {
  /** Asks to move this workspace of a device in, and not for a new one. */
  device?: {
    name: string;
    contents: Contents;
    /** What there is to do with the approval. */
    onApproved: (request: Request, ask: () => void) => ReactNode;
  };
}) => {
  const router = useRouter();
  const nameId = useId();
  const purposeId = useId();
  const [edited, setEdited] = useState<{ name?: string; purpose?: string }>({});
  const [error, setError] = useState<string>();
  const [asksAgain, setAsksAgain] = useState(false);
  const requests = useQuery(
    { type: 'workspace.requests.own', accountId },
    { retry: false, refetchInterval: 30_000, gcTime: 0 }
  );
  const { mutate, isPending } = useMutation();
  const latest = requests.data?.find(
    (request) =>
      (request.contents?.sourceId ?? null) ===
      (device?.contents.sourceId ?? null)
  );
  const created = useLiveQuery(
    (q) =>
      q
        .from({ workspaces: collections.workspaces })
        .where(({ workspaces }) => eq(workspaces.accountId, accountId)),
    [accountId]
  ).data?.find((workspace) => workspace.workspaceId === latest?.workspaceId);

  if (requests.isPending) return <p role="status">Checking your requests…</p>;
  if (!requests.data)
    return (
      <div className="flex flex-wrap items-center gap-2">
        <p role="alert">Could not load your requests.</p>
        <Button variant="outline" onClick={() => void requests.refetch()}>
          Try again
        </Button>
      </div>
    );

  const send = (
    input:
      | { action: 'ask'; request: WorkspaceRequestInput }
      | { action: 'withdraw'; requestId: string }
  ) => {
    setError(undefined);
    void mutate({
      input: { type: 'workspace.request', accountId, ...input },
      onSuccess: () => {
        setEdited({});
        setAsksAgain(false);
        void requests.refetch();
      },
      onError: ({ message }) => {
        setError(message);
        void requests.refetch();
      },
    });
  };
  const problem = error && (
    <p role="alert" className="text-sm text-destructive">
      {error}
    </p>
  );

  if (latest?.state === 'waiting')
    return (
      <section aria-label="Workspace request" className="space-y-3">
        <p role="status">
          Waiting for a server administrator to approve “{latest.name}”.
        </p>
        <p className="text-sm text-muted-foreground">
          {latest.purpose} · asked on{' '}
          {new Date(latest.createdAt).toLocaleDateString()}
        </p>
        {problem}
        <Button
          variant="outline"
          disabled={isPending}
          onClick={() => send({ action: 'withdraw', requestId: latest.id })}
        >
          Withdraw
        </Button>
        {onCancel && (
          <Button variant="ghost" onClick={onCancel}>
            Back
          </Button>
        )}
      </section>
    );

  if (device && latest?.state === 'approved' && !asksAgain)
    return device.onApproved(latest, () => setAsksAgain(true));
  if (device && latest?.state === 'moving')
    return (
      <section aria-label="Workspace request" className="space-y-3">
        <p role="status">
          “{latest.name}” is being moved here from another place already.
        </p>
        {problem}
        <Button
          variant="outline"
          disabled={isPending}
          onClick={() => send({ action: 'withdraw', requestId: latest.id })}
        >
          Stop that move
        </Button>
      </section>
    );

  // What was written before is there again, to be changed and sent.
  const before = latest?.state === 'done' ? undefined : latest;
  const name = edited.name ?? before?.name ?? device?.name ?? '';
  const parsed = workspaceRequestInputSchema.safeParse({
    name,
    purpose: edited.purpose ?? before?.purpose ?? '',
  });
  return (
    <section aria-label="Workspace request" className="space-y-4">
      {latest?.state === 'returned' && (
        <div role="status" className="rounded-md border p-3 text-sm">
          <p className="font-medium">
            A server administrator returned “{latest.name}”.
          </p>
          <p className="whitespace-pre-wrap break-words">{latest.reason}</p>
        </div>
      )}
      {device && latest?.state === 'revoked' && (
        <div role="status" className="rounded-md border p-3 text-sm">
          <p className="font-medium">
            A server administrator took the approval back.
          </p>
          <p className="whitespace-pre-wrap break-words">{latest.reason}</p>
        </div>
      )}
      {device && latest?.state === 'expired' && (
        <p role="status" className="text-sm">
          The approval was not used in time. Please ask again.
        </p>
      )}
      {!device && latest?.state === 'done' && (
        <p role="status" className="text-sm">
          “{latest.name}” was approved.{' '}
          {created && (
            <Button
              variant="link"
              className="h-auto p-0"
              onClick={() =>
                void router.navigate({
                  to: '/workspace/$userId',
                  params: { userId: created.userId },
                })
              }
            >
              Open
            </Button>
          )}
        </p>
      )}
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (parsed.success)
            send({
              action: 'ask',
              request: {
                name: parsed.data.name,
                purpose: parsed.data.purpose,
                ...(device && { contents: device.contents }),
              },
            });
          else
            setError('Write a name of at least 3 letters, and what it is for.');
        }}
      >
        <div className="space-y-1">
          <label htmlFor={nameId} className="text-sm font-medium">
            Name
          </label>
          <Input
            id={nameId}
            value={name}
            maxLength={100}
            disabled={isPending}
            onChange={({ target }) =>
              setEdited({ ...edited, name: target.value })
            }
          />
        </div>
        <div className="space-y-1">
          <label htmlFor={purposeId} className="text-sm font-medium">
            What is it for?
          </label>
          <Input
            id={purposeId}
            value={edited.purpose ?? before?.purpose ?? ''}
            maxLength={500}
            disabled={isPending}
            onChange={({ target }) =>
              setEdited({ ...edited, purpose: target.value })
            }
          />
        </div>
        {device && (
          <p className="text-sm text-muted-foreground">
            Administrators see only what is on this form:{' '}
            {describeContents(device.contents)}. They see no page before it is
            moved.
          </p>
        )}
        {problem}
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" disabled={isPending}>
            Ask
          </Button>
          {onCancel && (
            <Button type="button" variant="outline" onClick={onCancel}>
              Cancel
            </Button>
          )}
          <p className="text-sm text-muted-foreground">
            A server administrator approves it first.
          </p>
        </div>
      </form>
    </section>
  );
};
