// Modified in the Tsuzunowa fork.
import {
  ArrowLeftRight,
  Copy,
  Image,
  Images,
  FolderInput,
  LetterText,
  Link2,
  Lock,
  LockOpen,
  Settings,
  Share2,
  Trash2,
  FileInput,
} from 'lucide-react';
import { Fragment, useState } from 'react';
import { toast } from 'sonner';

import { LocalPageNode } from '@colanode/client/types';
import { NodeRole, hasNodeRole } from '@colanode/core';
import { NodeCollaboratorAudit } from '@colanode/ui/components/collaborators/node-collaborator-audit';
import {
  NodeDeleteDialog,
  useNodeDelete,
} from '@colanode/ui/components/nodes/node-delete-dialog';
import { NodeMoveDialog } from '@colanode/ui/components/nodes/node-move-dialog';
import { NodeMoveLabel } from '@colanode/ui/components/nodes/node-move-label';
import { NotionImportDialog } from '@colanode/ui/components/pages/notion-import-dialog';
import { NotionPageDialog } from '@colanode/ui/components/pages/notion-page-dialog';
import { PageExportMenuItem } from '@colanode/ui/components/pages/page-export';
import { PageShareDialog } from '@colanode/ui/components/pages/page-share-dialog';
import { PageUnusedImagesDialog } from '@colanode/ui/components/pages/page-unused-images-dialog';
import { PageUpdateDialog } from '@colanode/ui/components/pages/page-update-dialog';
import { TsuzunowaImportDialog } from '@colanode/ui/components/pages/tsuzunowa-import-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@colanode/ui/components/ui/dropdown-menu';
import { useApp } from '@colanode/ui/contexts/app';
import { useHasServer } from '@colanode/ui/contexts/server';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useDuplicateNode } from '@colanode/ui/hooks/use-duplicate-node';
import { usePageLock } from '@colanode/ui/hooks/use-page-lock';
import { createNotionPageTransferApi } from '@colanode/ui/lib/notion-page-transfer';

interface PageSettingsProps {
  page: LocalPageNode;
  role: NodeRole;
}

export const PageSettings = ({ page, role }: PageSettingsProps) => {
  const [menuOpen, setMenuOpen] = useState(false);
  const [showUpdateDialog, setShowUpdateDialog] = useState(false);
  const [showDeleteDialog, setShowDeleteModal] = useState(false);
  const deleteNode = useNodeDelete();

  const [shareScope, setShareScope] = useState<string | null>(null);
  const [showUnusedImages, setShowUnusedImages] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [showTransferImport, setShowTransferImport] = useState<
    false | true | 'oneNote'
  >(false);
  const [comparison, setComparison] = useState<string | null>(null);
  const [showMove, setShowMove] = useState(false);
  const app = useApp();
  const { workspaceId, accountId, userId } = useWorkspace();
  const scope = JSON.stringify([accountId, workspaceId, userId, page.id]);
  const canShare = app.type === 'web' && hasNodeRole(role, 'admin');
  const showShareDialog = canShare && shareScope === scope;
  if (shareScope !== null && !showShareDialog) setShareScope(null);

  const canEdit = hasNodeRole(role, 'editor');
  const canCompare = useHasServer() && canEdit && !page.publicationId;
  const locked = !!page.locked && !page.publicationId;
  const setLocked = usePageLock(page);
  const canChange = canEdit && !locked;
  // It cannot be brought back, and all that the lock is there for goes with it.
  const canDelete = canChange;
  const canDuplicate = canEdit && !page.publicationId;
  const duplicate = useDuplicateNode();

  return (
    <Fragment>
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen} modal={false}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label="Page settings"
            className="inline-flex size-8 items-center justify-center rounded-md hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Settings className="size-4 cursor-pointer text-muted-foreground hover:text-foreground" />
          </button>
        </DropdownMenuTrigger>
        {!showShareDialog && (
          <DropdownMenuContent
            side="bottom"
            className="mr-2 w-80"
            onCloseAutoFocus={(event) => {
              if (showShareDialog) event.preventDefault();
            }}
          >
            <DropdownMenuLabel>{page.name}</DropdownMenuLabel>
            <PageExportMenuItem />
            {canEdit && (
              <DropdownMenuItem onSelect={() => setShowImport(true)}>
                <FileInput className="size-4" /> Import from Notion
              </DropdownMenuItem>
            )}
            {canEdit && !page.publicationId && (
              <DropdownMenuItem onSelect={() => setShowTransferImport(true)}>
                <FileInput className="size-4" /> Import from Tsuzunowa
              </DropdownMenuItem>
            )}
            {window.tsuzunowaOneNote && canEdit && !page.publicationId && (
              <DropdownMenuItem
                onSelect={() => setShowTransferImport('oneNote')}
              >
                <FileInput className="size-4" /> Import from OneNote
              </DropdownMenuItem>
            )}
            {canCompare && (
              <DropdownMenuItem onSelect={() => setComparison(scope)}>
                <ArrowLeftRight className="size-4" /> Compare with Notion
              </DropdownMenuItem>
            )}
            {canEdit && !page.publicationId && (
              <DropdownMenuItem
                disabled={!hasNodeRole(role, 'admin')}
                onSelect={() => setShowMove(true)}
              >
                <FolderInput className="size-4" />
                <NodeMoveLabel canMove={hasNodeRole(role, 'admin')} />
              </DropdownMenuItem>
            )}
            {canShare && (
              <DropdownMenuItem
                onSelect={() => {
                  setMenuOpen(false);
                  setShareScope(scope);
                }}
              >
                <Share2 className="size-4" /> Share page
              </DropdownMenuItem>
            )}
            {app.type === 'web' && (
              <DropdownMenuItem
                onSelect={async () => {
                  try {
                    const link = new URL(
                      `/${workspaceId}/shared/${page.id}`,
                      window.location.origin
                    );
                    await navigator.clipboard.writeText(link.href);
                    toast.success('Page link copied');
                  } catch {
                    toast.error('Could not copy the page link.');
                  }
                }}
              >
                <Link2 className="size-4" /> Copy page link
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
            {canEdit && (
              <DropdownMenuItem onSelect={() => setShowUnusedImages(true)}>
                <Images className="size-4" /> Unused images
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              className="flex items-center gap-2 cursor-pointer"
              onClick={() => {
                if (!canChange) {
                  return;
                }

                setShowUpdateDialog(true);
              }}
              disabled={!canChange}
            >
              <LetterText className="size-4" />
              Rename
            </DropdownMenuItem>
            <DropdownMenuItem
              className="flex items-center gap-2 cursor-pointer"
              disabled={!canChange}
              onClick={() => {
                if (!canChange) {
                  return;
                }

                setShowUpdateDialog(true);
              }}
            >
              <Image className="size-4" />
              Update icon
            </DropdownMenuItem>
            {canEdit && !page.publicationId && (
              <DropdownMenuItem
                className="flex items-center gap-2 cursor-pointer"
                onSelect={() => setLocked(!locked)}
              >
                {locked ? (
                  <LockOpen className="size-4" />
                ) : (
                  <Lock className="size-4" />
                )}
                {locked ? 'Unlock page' : 'Lock page'}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              className="flex items-center gap-2 cursor-pointer"
              disabled={!canDuplicate}
              onSelect={() => void duplicate(page)}
            >
              <Copy className="size-4" />
              Duplicate
            </DropdownMenuItem>
            <DropdownMenuItem
              className="flex items-center gap-2 cursor-pointer"
              onClick={() => {
                if (!canDelete) {
                  return;
                }

                deleteNode(page.id, () => setShowDeleteModal(true));
              }}
              disabled={!canDelete}
            >
              <Trash2 className="size-4" />
              {canEdit && locked ? 'Delete (unlock first)' : 'Delete'}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>Created by</DropdownMenuLabel>
            <DropdownMenuItem>
              <NodeCollaboratorAudit
                collaboratorId={page.createdBy}
                date={page.createdAt}
              />
            </DropdownMenuItem>
            {page.updatedBy && page.updatedAt && (
              <Fragment>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>Last updated by</DropdownMenuLabel>
                <DropdownMenuItem>
                  <NodeCollaboratorAudit
                    collaboratorId={page.updatedBy}
                    date={page.updatedAt}
                  />
                </DropdownMenuItem>
              </Fragment>
            )}
          </DropdownMenuContent>
        )}
      </DropdownMenu>
      {showShareDialog && (
        <PageShareDialog
          pageId={page.id}
          onClose={() => {
            setMenuOpen(false);
            setShareScope(null);
          }}
        />
      )}
      {showUnusedImages && (
        <PageUnusedImagesDialog
          pageId={page.id}
          onClose={() => setShowUnusedImages(false)}
        />
      )}
      {showImport && (
        <NotionImportDialog
          parentId={page.id}
          onClose={() => setShowImport(false)}
        />
      )}
      {showTransferImport && (
        <TsuzunowaImportDialog
          oneNote={showTransferImport === 'oneNote'}
          parentId={page.id}
          onClose={() => setShowTransferImport(false)}
        />
      )}
      {canCompare && comparison === scope && (
        <NotionPageDialog
          key={scope}
          page={page}
          api={createNotionPageTransferApi(userId, page.id)}
          onClose={() => setComparison(null)}
        />
      )}
      {showMove && (
        <NodeMoveDialog node={page} onClose={() => setShowMove(false)} />
      )}
      <NodeDeleteDialog
        id={page.id}
        title="Are you sure you want delete this page?"
        description="This page will no longer be accessible by you or others you've shared it with."
        open={showDeleteDialog}
        onOpenChange={setShowDeleteModal}
      />
      <PageUpdateDialog
        page={page}
        role={role}
        open={showUpdateDialog}
        onOpenChange={setShowUpdateDialog}
      />
    </Fragment>
  );
};
