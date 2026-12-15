import { type FormEvent, useEffect, useState } from 'react';
import { toast } from 'sonner';

import type {
  SpaceInvitation,
  SpaceInvitationInput,
} from '@colanode/client/mutations';
import { collections } from '@colanode/ui/collections';
import { Button } from '@colanode/ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@colanode/ui/components/ui/dialog';
import { Input } from '@colanode/ui/components/ui/input';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

const roleLabel: Record<SpaceInvitation['role'], string> = {
  viewer: 'Can view',
  editor: 'Can edit',
};

export const SpaceInvitationDialog = ({
  spaceId,
  onClose,
}: {
  spaceId: string;
  onClose: () => void;
}) => {
  const { accountId, userId } = useWorkspace();
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<SpaceInvitation['role']>('viewer');
  const [inviteLink, setInviteLink] = useState('');
  const [invitations, setInvitations] = useState<SpaceInvitation[]>([]);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');

  const refresh = async () => {
    const result = await window.colanode.executeMutation({
      type: 'space.invitation',
      action: 'list',
      userId,
      spaceId,
    });
    if (!result.success) throw new Error(result.error.message);
    if (result.output.action === 'list')
      setInvitations(result.output.invitations);
  };

  useEffect(() => {
    void refresh()
      .catch((cause: unknown) =>
        setError(
          cause instanceof Error ? cause.message : 'Could not load invitations.'
        )
      )
      .finally(() => setBusy(false));
  }, [spaceId, userId]);

  const submit = async (input: SpaceInvitationInput) => {
    setBusy(true);
    setError('');
    setInviteLink('');
    try {
      const server = collections.accounts.get(accountId)?.server;
      if (!server && input.action === 'invite')
        throw new Error('Could not identify the invitation server.');
      const result = await window.colanode.executeMutation(input);
      if (!result.success) throw new Error(result.error.message);
      if (result.output.action === 'invite') {
        if (result.output.token && server) {
          const url = new URL('/space-invite', window.location.origin);
          url.hash = new URLSearchParams({
            token: result.output.token,
            server,
          }).toString();
          setInviteLink(url.href);
        } else {
          toast.success('Space access updated');
        }
        setEmail('');
      }
      await refresh();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Could not update invitations.'
      );
    } finally {
      setBusy(false);
    }
  };

  const invite = (event: FormEvent) => {
    event.preventDefault();
    if (!email.trim() || busy) return;
    void submit({
      type: 'space.invitation',
      action: 'invite',
      userId,
      spaceId,
      email: email.trim(),
      role,
    });
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(inviteLink);
      toast.success('Invitation link copied');
    } catch {
      toast.error('Could not copy the link');
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Invite to Space</DialogTitle>
          <DialogDescription>
            Existing members receive access immediately. Send the invitation
            link to new guests. The link expires after 7 days.
          </DialogDescription>
        </DialogHeader>
        <form className="flex flex-wrap gap-2" onSubmit={invite}>
          <Input
            type="email"
            aria-label="Invitee email"
            placeholder="Email address"
            className="min-w-40 flex-1"
            maxLength={256}
            required
            disabled={busy}
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
          <select
            className="rounded-md border bg-background px-2 text-sm"
            aria-label="Space access"
            disabled={busy}
            value={role}
            onChange={(event) =>
              setRole(event.target.value === 'editor' ? 'editor' : 'viewer')
            }
          >
            <option value="viewer">Can view</option>
            <option value="editor">Can edit</option>
          </select>
          <Button type="submit" disabled={busy || !email.trim()}>
            Invite
          </Button>
        </form>
        {inviteLink && (
          <div className="flex gap-2">
            <Input
              aria-label="Space invitation link"
              readOnly
              value={inviteLink}
              onFocus={(event) => event.currentTarget.select()}
            />
            <Button variant="outline" onClick={() => void copy()}>
              Copy link
            </Button>
          </div>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        {invitations.length > 0 && (
          <div className="max-h-60 overflow-y-auto">
            <h3 className="text-sm font-medium">Pending invitations</h3>
            <ul className="divide-y">
              {invitations.map((pending) => (
                <li
                  key={pending.email}
                  className="flex items-center justify-between gap-2 py-2 text-sm"
                >
                  <div className="min-w-0">
                    <p className="truncate">{pending.email}</p>
                    <p className="text-muted-foreground">
                      {roleLabel[pending.role]} · Expires{' '}
                      {new Date(pending.expiresAt).toLocaleDateString()}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    aria-label={`Cancel invitation for ${pending.email}`}
                    onClick={() =>
                      void submit({
                        type: 'space.invitation',
                        action: 'cancel',
                        userId,
                        spaceId,
                        email: pending.email,
                      })
                    }
                  >
                    Cancel
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
};
