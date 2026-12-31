// Modified in the Tsuzunowa fork.
import { Copy, X } from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';
import { toast } from 'sonner';

import type {
  PageShareInvitation,
  PageShareMutationInput,
  PageShareRole,
  PageShareViewer,
} from '@colanode/client/mutations';
import type { User } from '@colanode/client/types';
import { canSeeEmailAddresses, shareRoleNames } from '@colanode/core';
import { collections } from '@colanode/ui/collections';
import { GroupAccess } from '@colanode/ui/components/collaborators/group-access';
import { InvitationLinks } from '@colanode/ui/components/collaborators/invitation-links';
import { InviteePicker } from '@colanode/ui/components/collaborators/invitee-picker';
import { NodeCollaboratorSearch } from '@colanode/ui/components/collaborators/node-collaborator-search';
import { EverythingBelowAccess } from '@colanode/ui/components/pages/everything-below-access';
import { FolderPageAccess } from '@colanode/ui/components/pages/folder-page-access';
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
import {
  inviteEach,
  type Invitee,
  type InviteLink,
  isSameEmail,
  readInvitees,
  readRemainingText,
} from '@colanode/ui/lib/invitees';

interface PageShareDialogProps {
  pageId: string;
  onClose: () => void;
}

export const PageShareDialog = ({ pageId, onClose }: PageShareDialogProps) => {
  const { userId, accountId, workspaceId } = useWorkspace();
  return (
    <PageShareForm
      key={JSON.stringify([accountId, workspaceId, userId, pageId])}
      pageId={pageId}
      onClose={onClose}
    />
  );
};

const PageShareForm = ({ pageId, onClose }: PageShareDialogProps) => {
  const workspace = useWorkspace();
  const { userId, workspaceId, accountId } = workspace;
  const page = workspace.collections.nodes.get(pageId);
  // Somebody who is not shown addresses chooses people by name.
  const choosesByName = !canSeeEmailAddresses(workspace.role);
  const [members, setMembers] = useState<User[]>([]);
  const [viewers, setViewers] = useState<PageShareViewer[]>([]);
  const [invitations, setInvitations] = useState<PageShareInvitation[]>([]);
  const [people, setPeople] = useState<Invitee[]>([]);
  const [text, setText] = useState('');
  const [role, setRole] = useState<PageShareRole>('viewer');
  const [inviteLinks, setInviteLinks] = useState<InviteLink[]>([]);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');

  const refresh = async () => {
    const result = await window.colanode.executeMutation({
      type: 'page.share',
      action: 'list',
      userId,
      pageId,
    });
    if (!result.success) throw new Error(result.error.message);
    if (result.output.action === 'list') {
      setViewers(result.output.viewers);
      setInvitations(result.output.invitations ?? []);
    }
  };

  useEffect(() => {
    void refresh()
      .catch(() => setError('Could not load page sharing.'))
      .finally(() => setBusy(false));
  }, [pageId, userId]);

  const dropLink = (email: string) =>
    setInviteLinks((links) =>
      links.filter((link) => !isSameEmail(link.email, email))
    );

  const submit = async (input: PageShareMutationInput): Promise<boolean> => {
    setBusy(true);
    setError('');
    try {
      const result = await window.colanode.executeMutation(input);
      if (!result.success) throw new Error(result.error.message);
      if (input.action === 'cancel-invitation') dropLink(input.email);
      try {
        await refresh();
      } catch {
        setViewers([]);
        setInvitations([]);
        setError(
          'Could not reload access. Reopen sharing to check the current permissions.'
        );
      }
      return true;
    } catch (error) {
      setError(
        error instanceof Error
          ? error.message
          : 'Could not update page sharing.'
      );
      return false;
    } finally {
      setBusy(false);
    }
  };

  const inviteOne = async ({ email, inWorkspace }: Invitee) => {
    const result = await window.colanode.executeMutation({
      type: 'page.share',
      action: 'invite',
      userId,
      pageId,
      email,
      role,
      // Only someone picked from the search is known to have an account.
      ...(inWorkspace === false && { direct: true }),
      includeEverything: true,
    });
    if (!result.success) throw new Error(result.error.message);
    if (result.output.action !== 'invite' || !result.output.token) return;
    const server = collections.accounts.get(accountId)?.server;
    if (!server) throw new Error('Could not identify the invitation server.');
    const url = new URL('/page-invite', window.location.origin);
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
      toast.success('Page access updated');
    try {
      await refresh();
    } catch {
      setViewers([]);
      setInvitations([]);
      setError(
        [
          ...errors,
          'Could not reload access. Reopen sharing to check the current permissions.',
        ].join('\n')
      );
    } finally {
      setBusy(false);
    }
  };

  const addMembers = async () => {
    for (const person of members) {
      const share = {
        type: 'page.share',
        action: 'set',
        userId,
        pageId,
        viewerId: person.id,
        enabled: true,
      } as const;
      if (!(await submit({ ...share, includeEverything: true }))) return;
      // A new share only allows viewing.
      if (role !== 'viewer' && !(await submit({ ...share, role }))) return;
      setMembers((current) => current.filter(({ id }) => id !== person.id));
    }
  };

  const copy = async (link: string, label: string) => {
    try {
      await navigator.clipboard.writeText(link);
      toast.success(label);
    } catch {
      toast.error('Could not copy the link.');
    }
  };

  const sharedLink = new URL(
    `/${workspaceId}/shared/${pageId}`,
    window.location.origin
  ).href;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-h-[90dvh] grid-cols-[minmax(0,1fr)] overflow-y-auto p-4 sm:p-6">
        <DialogHeader>
          <DialogTitle>Share page</DialogTitle>
          <DialogDescription>
            {choosesByName
              ? 'Choose people by name, or invite by email.'
              : 'Search for people by name or email.'}{' '}
            Access includes child pages and attachments added now or later.
            People who can already see this Space also get this access on
            folders and databases below the page. For others, pages inside
            folders are off until you turn them on. Changes apply on the next
            request. Previously loaded content and downloaded files remain with
            the viewer.
          </DialogDescription>
        </DialogHeader>
        {choosesByName && (
          <div className="flex gap-2">
            <div className="min-w-0 flex-1">
              <NodeCollaboratorSearch
                value={members}
                onChange={setMembers}
                excluded={[userId, ...viewers.map((viewer) => viewer.id)]}
              />
            </div>
            <Button
              disabled={busy || members.length === 0}
              onClick={() => void addMembers()}
            >
              Add
            </Button>
          </div>
        )}
        <form
          className="flex flex-wrap items-start gap-2"
          onSubmit={(event) => void invite(event)}
        >
          {choosesByName ? (
            <Input
              type="email"
              aria-label="Invitee email"
              placeholder="Email address"
              required
              value={text}
              disabled={busy}
              onChange={(event) => setText(event.target.value)}
              className="min-w-0 flex-1 basis-40"
            />
          ) : (
            <InviteePicker
              target={{ type: 'page', id: pageId }}
              role={role}
              value={people}
              onChange={setPeople}
              text={text}
              onTextChange={setText}
              disabled={busy}
            />
          )}
          <select
            aria-label="Page access"
            className="h-9 rounded-md border bg-background px-2 text-sm"
            value={role}
            disabled={busy}
            onChange={(event) => setRole(event.target.value as PageShareRole)}
          >
            <option value="viewer">{shareRoleNames.viewer}</option>
            <option value="editor">{shareRoleNames.editor}</option>
          </select>
          <Button type="submit" disabled={busy || !invitees.length}>
            Invite
          </Button>
        </form>
        <InvitationLinks links={inviteLinks} />
        <Button
          variant="outline"
          className="justify-self-start"
          onClick={() => void copy(sharedLink, 'Page link copied')}
        >
          <Copy className="size-4" /> Copy link
        </Button>
        {error && (
          <p
            role="alert"
            className="whitespace-pre-line text-sm text-destructive"
          >
            {error}
          </p>
        )}
        {viewers.length + invitations.length > 0 && (
          <ul className="divide-y border-t pt-2">
            {viewers.map((viewer) => (
              <li key={viewer.id} className="py-1">
                <div className="flex items-center justify-between gap-3 text-sm">
                  <span className="truncate">
                    {viewer.name}{' '}
                    <span className="text-muted-foreground">
                      {viewer.email}
                    </span>
                  </span>
                  <span className="ml-auto shrink-0">
                    {shareRoleNames[viewer.role]}
                  </span>
                  <Button
                    size="icon"
                    variant="ghost"
                    disabled={busy}
                    aria-label={`Remove access for ${viewer.name}`}
                    onClick={() =>
                      void submit({
                        type: 'page.share',
                        action: 'set',
                        userId,
                        pageId,
                        viewerId: viewer.id,
                        enabled: false,
                      })
                    }
                  >
                    <X className="size-4" />
                  </Button>
                </div>
                {viewer.seesSpace || viewer.partialSync !== undefined ? (
                  <EverythingBelowAccess
                    name={viewer.email || viewer.name}
                    pageName={
                      !viewer.seesSpace && viewer.partialSync !== undefined
                        ? page?.type === 'page'
                          ? page.name
                          : 'this page'
                        : undefined
                    }
                    role={viewer.role}
                    enabled={
                      (viewer.seesSpace && viewer.includeEverything === true) ||
                      viewer.partialSync === true
                    }
                    disabled={busy}
                    save={(includeEverything) =>
                      void submit({
                        type: 'page.share',
                        action: 'set',
                        pageId,
                        userId,
                        viewerId: viewer.id,
                        enabled: true,
                        includeEverything,
                        ...(!viewer.seesSpace &&
                          includeEverything && {
                            confirmPartialSync: viewer.role,
                          }),
                      })
                    }
                  />
                ) : (
                  <FolderPageAccess
                    key={JSON.stringify([
                      viewer.role,
                      viewer.includeFolderDescendants,
                    ])}
                    pageId={pageId}
                    subject={{ kind: 'viewer', viewerId: viewer.id }}
                    name={viewer.email || viewer.name}
                    enabled={viewer.includeFolderDescendants === true}
                    disabled={busy}
                    save={async (includeFolderDescendants, previewToken) => {
                      await submit({
                        type: 'page.share',
                        action: 'set',
                        pageId,
                        userId,
                        viewerId: viewer.id,
                        enabled: true,
                        includeFolderDescendants,
                        ...(previewToken ? { previewToken } : {}),
                      });
                    }}
                  />
                )}
              </li>
            ))}
            {invitations.map((invitation) => (
              <li
                key={invitation.email}
                className="flex items-center justify-between gap-3 py-1 text-sm"
              >
                <span className="truncate">{invitation.email}</span>
                <span className="ml-auto shrink-0 text-muted-foreground">
                  {shareRoleNames[invitation.role]} · Pending
                </span>
                <Button
                  size="icon"
                  variant="ghost"
                  disabled={busy}
                  aria-label={`Cancel invitation for ${invitation.email}`}
                  onClick={() =>
                    void submit({
                      type: 'page.share',
                      action: 'cancel-invitation',
                      userId,
                      pageId,
                      email: invitation.email,
                    })
                  }
                >
                  <X className="size-4" />
                </Button>
              </li>
            ))}
          </ul>
        )}
        <GroupAccess targetId={pageId} page />
      </DialogContent>
    </Dialog>
  );
};
