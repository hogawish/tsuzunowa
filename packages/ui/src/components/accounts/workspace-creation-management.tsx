import { useId, useState } from 'react';

import type { WorkspaceCreationTarget } from '@colanode/client/mutations';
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

  if (capability.data !== true) return null;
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
  const { mutate, isPending } = useMutation();

  const showError = ({ message }: { message: string }) => {
    setTarget(undefined);
    setError(message);
  };

  const setAllowed = (selected: WorkspaceCreationTarget) => {
    setError(undefined);
    void mutate({
      input: {
        type: 'workspace.creation-grant',
        action: 'set',
        operatorAccountId: accountId,
        accountId: selected.accountId,
        allowed: !selected.allowed,
      },
      onSuccess: (result) => {
        if (result.action !== 'set') return;
        setTarget({ ...selected, ...result.grant });
        if (selected.accountId === accountId) onOwnGrantChanged?.();
      },
      onError: showError,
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
              {target.allowed
                ? 'Workspace creation allowed'
                : 'Workspace creation blocked'}
            </p>
            {!target.active && (
              <p className="text-sm text-muted-foreground">
                Account is inactive.
              </p>
            )}
          </div>
          <Button
            type="button"
            variant={target.allowed ? 'outline' : 'default'}
            disabled={isPending || (!target.active && !target.allowed)}
            onClick={() => setAllowed(target)}
          >
            {target.allowed ? 'Revoke access' : 'Grant access'}
          </Button>
        </div>
      )}
    </section>
  );
};
