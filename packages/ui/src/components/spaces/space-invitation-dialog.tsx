import { type FormEvent, useEffect, useState } from 'react';
import { toast } from 'sonner';

import type {
  SpaceInvitation,
  SpaceInvitationInput,
} from '@colanode/client/mutations';
import { collections } from '@colanode/ui/collections';
import { InvitationLinks } from '@colanode/ui/components/collaborators/invitation-links';
import { InviteePicker } from '@colanode/ui/components/collaborators/invitee-picker';
import { Button } from '@colanode/ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@colanode/ui/components/ui/dialog';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import {
  inviteEach,
  type Invitee,
  type InviteLink,
  isSameEmail,
  readInvitees,
  readRemainingText,
} from '@colanode/ui/lib/invitees';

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
  const [people, setPeople] = useState<Invitee[]>([]);
  const [text, setText] = useState('');
  const [role, setRole] = useState<SpaceInvitation['role']>('viewer');
  const [inviteLinks, setInviteLinks] = useState<InviteLink[]>([]);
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
    try {
      const result = await window.colanode.executeMutation(input);
      if (!result.success) throw new Error(result.error.message);
      if (input.action === 'cancel')
        setInviteLinks((links) =>
          links.filter((link) => !isSameEmail(link.email, input.email))
        );
      await refresh();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Could not update invitations.'
      );
    } finally {
      setBusy(false);
    }
  };

  const inviteOne = async ({ email, inWorkspace }: Invitee) => {
    const server = collections.accounts.get(accountId)?.server;
    if (!server) throw new Error('Could not identify the invitation server.');
    const result = await window.colanode.executeMutation({
      type: 'space.invitation',
      action: 'invite',
      userId,
      spaceId,
      email,
      role,
      // Only someone picked from the search is known to have an account.
      ...(inWorkspace === false && { direct: true }),
    });
    if (!result.success) throw new Error(result.error.message);
    if (result.output.action !== 'invite' || !result.output.token) return;
    const url = new URL('/space-invite', window.location.origin);
    url.hash = new URLSearchParams({
      token: result.output.token,
      server,
    }).toString();
    return url.href;
  };

  const invitees = readInvitees(people, text);

  const invite = async (event: FormEvent) => {
    event.preventDefault();
    if (!invitees.length || busy) return;
    setBusy(true);
    setError('');
    setInviteLinks([]);
    const { links, failed, errors } = await inviteEach(invitees, inviteOne);
    setInviteLinks(links);
    setPeople(failed);
    setText(readRemainingText);
    setError(errors.join('\n'));
    if (invitees.length > links.length + failed.length)
      toast.success('Space access updated');
    try {
      await refresh();
    } catch {
      setError([...errors, 'Could not load invitations.'].join('\n'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-h-[90dvh] grid-cols-[minmax(0,1fr)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Invite to Space</DialogTitle>
          <DialogDescription>
            Members and people you pick from the suggestions receive access
            immediately. Send the invitation link to anyone else. The link
            expires after 7 days.
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-wrap items-start gap-2"
          onSubmit={(event) => void invite(event)}
        >
          <InviteePicker
            target={{ type: 'space', id: spaceId }}
            role={role}
            value={people}
            onChange={setPeople}
            text={text}
            onTextChange={setText}
            disabled={busy}
          />
          <select
            className="h-9 rounded-md border bg-background px-2 text-sm"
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
          <Button type="submit" disabled={busy || !invitees.length}>
            Invite
          </Button>
        </form>
        <InvitationLinks links={inviteLinks} />
        {error && (
          <p
            role="alert"
            className="whitespace-pre-line text-sm text-destructive"
          >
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
