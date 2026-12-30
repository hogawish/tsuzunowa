import { useId, useState } from 'react';

import type { WorkspaceCreationTarget } from '@colanode/client/mutations';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@colanode/ui/components/ui/alert-dialog';
import { Button } from '@colanode/ui/components/ui/button';
import { Input } from '@colanode/ui/components/ui/input';
import { useMutation } from '@colanode/ui/hooks/use-mutation';
import { useQuery } from '@colanode/ui/hooks/use-query';

interface WorkspaceCreationManagementProps {
  accountId: string;
  onOwnGrantChanged?: () => void;
}

export const WorkspaceCreationManagement = ({
  accountId,
  onOwnGrantChanged,
}: WorkspaceCreationManagementProps) => {
  const capability = useQuery(
    { type: 'creation.capability', accountId, management: true },
    { retry: false }
  );

  if (capability.isError || capability.data !== true) return null;
  return (
    <WorkspaceCreationGrantForm
      key={accountId}
      accountId={accountId}
      onOwnGrantChanged={onOwnGrantChanged}
    />
  );
};

const WorkspaceCreationGrantForm = ({
  accountId,
  onOwnGrantChanged,
}: WorkspaceCreationManagementProps) => {
  const emailId = useId();
  const [email, setEmail] = useState('');
  const [target, setTarget] = useState<WorkspaceCreationTarget>();
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [cursor, setCursor] = useState<string>();
  const [revoke, setRevoke] = useState<WorkspaceCreationTarget>();
  const [audit, setAudit] = useState<WorkspaceCreationTarget>();
  const [auditVersion, setAuditVersion] = useState(0);
  const grants = useQuery(
    { type: 'workspace.creation-grants', operation: 'list', accountId, cursor },
    { gcTime: 0, retry: false }
  );
  const page =
    !grants.isError && grants.data?.kind === 'list'
      ? grants.data.page
      : undefined;
  const { mutate, isPending } = useMutation();

  const showError = ({ message }: { message: string }) => {
    setTarget(undefined);
    setError(message);
  };

  const setAllowed = (selected: WorkspaceCreationTarget, allowed: boolean) => {
    setError(undefined);
    setNotice(undefined);
    void mutate({
      input: {
        type: 'workspace.creation-grant',
        action: 'set',
        operatorAccountId: accountId,
        accountId: selected.accountId,
        allowed,
      },
      onSuccess: (result) => {
        if (result.action !== 'set') return;
        setTarget((current) =>
          current?.accountId === selected.accountId
            ? { ...current, ...result.grant }
            : current
        );
        setNotice(
          result.grant.allowed
            ? `Access granted to ${selected.email}.`
            : `Access revoked for ${selected.email}.`
        );
        if (cursor === undefined) void grants.refetch();
        else setCursor(undefined);
        if (audit?.accountId === selected.accountId)
          setAuditVersion((version) => version + 1);
        if (selected.accountId === accountId) onOwnGrantChanged?.();
      },
      onError: ({ message }) => {
        setError(message);
        void grants.refetch();
      },
    });
  };

  return (
    <section className="space-y-4 border-t pt-6">
      <h2 className="text-xl font-semibold">Workspace creation access</h2>
      <form
        className="space-y-2"
        onSubmit={(event) => {
          event.preventDefault();
          setTarget(undefined);
          setError(undefined);
          void mutate({
            input: {
              type: 'workspace.creation-grant',
              action: 'lookup',
              operatorAccountId: accountId,
              email: email.trim(),
            },
            onSuccess: (result) => {
              if (result.action === 'lookup') setTarget(result.target);
            },
            onError: showError,
          });
        }}
      >
        <label className="text-sm font-medium" htmlFor={emailId}>
          Account email
        </label>
        <div className="flex flex-wrap gap-2">
          <Input
            id={emailId}
            type="email"
            value={email}
            required
            disabled={isPending}
            className="min-w-48 flex-1"
            onChange={(event) => {
              setEmail(event.currentTarget.value);
              setTarget(undefined);
              setError(undefined);
            }}
          />
          <Button type="submit" variant="outline" disabled={isPending}>
            Find account
          </Button>
        </div>
      </form>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {target && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 break-words">
            <p className="font-medium">{target.name}</p>
            <p className="text-sm text-muted-foreground">{target.email}</p>
            <p role="status" className="text-sm">
              {!target.allowed
                ? 'Workspace creation blocked'
                : target.changedAt === null
                  ? 'Workspace creation allowed as a server operator'
                  : 'Workspace creation allowed'}
            </p>
            {!target.active && (
              <p className="text-sm text-muted-foreground">
                Account is inactive.
              </p>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="ghost"
              onClick={() => setAudit(target)}
              aria-label={`View history for ${target.email}`}
            >
              View history
            </Button>
            <Button
              type="button"
              variant={target.allowed ? 'outline' : 'default'}
              disabled={isPending || (!target.active && !target.allowed)}
              onClick={() =>
                target.allowed ? setRevoke(target) : setAllowed(target, true)
              }
            >
              {target.allowed ? 'Revoke access' : 'Grant access'}
            </Button>
          </div>
        </div>
      )}
      {notice && <p role="status">{notice}</p>}

      <section
        aria-label="Current Workspace creation grants"
        className="space-y-3"
      >
        <h3 className="font-semibold">Current Workspace creation grants</h3>
        <p className="text-sm text-muted-foreground">
          Server operators can create Workspaces without a grant. To stop one,
          find the account above and revoke access.
        </p>
        {grants.isError && (
          <div className="flex flex-wrap items-center gap-2">
            <p role="alert">Could not load the current grants.</p>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void grants.refetch()}
            >
              Retry
            </Button>
          </div>
        )}
        {grants.isPending && <p role="status">Loading grants…</p>}
        {page && (
          <>
            {page.items.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {cursor ? 'No more grants.' : 'No creation grants.'}
              </p>
            ) : (
              <ul className="divide-y">
                {page.items.map((grant) => (
                  <li
                    key={grant.accountId}
                    className="flex flex-wrap items-center justify-between gap-2 py-2"
                  >
                    <div className="min-w-0 break-words text-sm">
                      <p className="font-medium">{grant.name}</p>
                      <p className="text-muted-foreground">{grant.email}</p>
                      {!grant.active && <p>Account is inactive.</p>}
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => setAudit(grant)}
                        aria-label={`View history for ${grant.email}`}
                      >
                        View history
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={isPending}
                        onClick={() => setRevoke(grant)}
                        aria-label={`Revoke access for ${grant.email}`}
                      >
                        Revoke access
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
            <GrantPageControls
              cursor={cursor}
              nextCursor={page.nextCursor}
              setCursor={setCursor}
            />
          </>
        )}
      </section>

      {audit && (
        <WorkspaceCreationAudit
          key={`${audit.accountId}:${auditVersion}`}
          accountId={accountId}
          target={audit}
          onClose={() => setAudit(undefined)}
        />
      )}

      <AlertDialog
        open={!!revoke}
        onOpenChange={(open) => !open && setRevoke(undefined)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Revoke Workspace creation access?
            </AlertDialogTitle>
            <AlertDialogDescription>
              {revoke?.email} will lose the ability to create a Workspace with
              this access. Their existing memberships retain their current
              access.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => revoke && setAllowed(revoke, false)}
            >
              Revoke access
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
};

const WorkspaceCreationAudit = ({
  accountId,
  target,
  onClose,
}: {
  accountId: string;
  target: WorkspaceCreationTarget;
  onClose: () => void;
}) => {
  const [cursor, setCursor] = useState<string>();
  const audit = useQuery(
    {
      type: 'workspace.creation-grants',
      operation: 'audit',
      accountId,
      targetAccountId: target.accountId,
      cursor,
    },
    { gcTime: 0, retry: false }
  );
  const page =
    !audit.isError && audit.data?.kind === 'audit'
      ? audit.data.page
      : undefined;
  return (
    <section
      aria-label="Workspace creation grant history"
      className="space-y-3 border-t pt-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="break-words text-sm font-semibold">
          Creation grant history for {target.email}
        </h3>
        <Button type="button" size="sm" variant="ghost" onClick={onClose}>
          Close history
        </Button>
      </div>
      {audit.isPending && <p role="status">Loading grant history…</p>}
      {audit.isError && (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert">Could not load the grant history.</p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void audit.refetch()}
          >
            Retry
          </Button>
        </div>
      )}
      {page && (
        <>
          {page.items.length === 0 && (
            <p className="text-sm text-muted-foreground">
              No grant changes on this page.
            </p>
          )}
          <ol className="space-y-2 text-sm">
            {page.items.map((change) => (
              <li key={change.sequence} className="break-words">
                {change.allowed ? 'Granted' : 'Revoked'} by{' '}
                {change.actorName
                  ? `${change.actorName} (${change.changedBy})`
                  : change.changedBy}
                {' · '}
                <time dateTime={change.changedAt}>
                  {new Date(change.changedAt).toLocaleString()}
                </time>
              </li>
            ))}
          </ol>
          <GrantPageControls
            cursor={cursor}
            nextCursor={page.nextCursor}
            setCursor={setCursor}
          />
        </>
      )}
    </section>
  );
};

const GrantPageControls = ({
  cursor,
  nextCursor,
  setCursor,
}: {
  cursor?: string;
  nextCursor: string | null;
  setCursor: (cursor?: string) => void;
}) => (
  <div className="flex gap-2">
    {cursor && (
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={() => setCursor()}
      >
        First page
      </Button>
    )}
    {nextCursor && (
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={() => setCursor(nextCursor)}
      >
        Next page
      </Button>
    )}
  </div>
);
