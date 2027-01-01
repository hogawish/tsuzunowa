// Modified in the Tsuzunowa fork.
import { Link } from '@tanstack/react-router';
import { isEqual } from 'lodash-es';
import { useCallback, useEffect, useRef, useState } from 'react';

import type { SharedPage } from '@colanode/client/mutations';
import { type RichTextContent, shareRoleNames } from '@colanode/core';
import {
  PageExport,
  PageExportProvider,
  PageExportSettings,
} from '@colanode/ui/components/pages/page-export';
import { SharedPageDocument } from '@colanode/ui/components/pages/shared-page-document';
import {
  SharedPageEditor,
  type SharedPageEditorHandle,
} from '@colanode/ui/components/pages/shared-page-editor';
import { DeletedNotice } from '@colanode/ui/components/trash/deleted-notice';
import { Button } from '@colanode/ui/components/ui/button';
import { SharedDraftsContext } from '@colanode/ui/contexts/shared-drafts';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useCreateSharedChild } from '@colanode/ui/hooks/use-create-shared-child';
import { useFollowBlockLink } from '@colanode/ui/hooks/use-follow-block-link';
import { useReadingPosition } from '@colanode/ui/hooks/use-reading-position';
import {
  readSharedPage,
  saveSharedPage,
} from '@colanode/ui/lib/shared-page-save';

export const SharedPageView = ({ pageId }: { pageId: string }) => {
  const followBlockLink = useFollowBlockLink();
  const { userId } = useWorkspace();
  const viewportRef = useRef<HTMLDivElement>(null!);
  const { scrollId } = useReadingPosition(viewportRef);
  return (
    <div
      ref={viewportRef}
      data-scroll-restoration-id={scrollId}
      className="h-full overflow-y-auto overscroll-contain"
      onClickCapture={followBlockLink}
    >
      <div>
        <SharedPageContent
          key={JSON.stringify([userId, pageId])}
          pageId={pageId}
        />
      </div>
    </div>
  );
};

const SharedPageContent = ({ pageId }: { pageId: string }) => {
  const { userId, workspaceId } = useWorkspace();
  const children = useCreateSharedChild(userId);
  const [destination, setDestination] = useState('');
  const [page, setPage] = useState<SharedPage | null>(null);
  const [busy, setBusy] = useState(true);
  /** Counts the bodies that came from the server, each for a new editor. */
  const [bodyCount, setBodyCount] = useState(0);
  const [unsupported, setUnsupported] = useState(false);
  const shown = useRef<SharedPage | null>(null);
  const revision = useRef<string | null>(null);
  const editor = useRef<SharedPageEditorHandle | null>(null);
  const reads = useRef(0);
  const isOutdated = useRef(false);
  /** Rows that are open in databases on this page. */
  const drafts = useRef(new Set<() => boolean>());
  const holdDraft = useCallback((hasDraft: () => boolean) => {
    drafts.current.add(hasDraft);
    return () => void drafts.current.delete(hasDraft);
  }, []);

  const refresh = useCallback(async () => {
    const wait = () => {
      // Reading it again would replace what is not saved yet.
      isOutdated.current = true;
      editor.current?.saveNow();
    };
    const hasUnsaved = () =>
      editor.current?.hasUnsaved() ||
      [...drafts.current].some((hasDraft) => hasDraft());
    if (hasUnsaved()) return wait();
    isOutdated.current = false;
    const read = ++reads.current;
    const next = await readSharedPage(userId, pageId);
    if (read !== reads.current) return;
    setBusy(false);
    if (hasUnsaved()) return wait();
    if (next === undefined && shown.current) {
      // Without an answer, what is on the screen stays there.
      isOutdated.current = true;
      return;
    }
    if (
      next &&
      shown.current &&
      next.revision === revision.current &&
      next.canEdit === shown.current.canEdit &&
      !!next.locked === !!shown.current.locked
    ) {
      // The editor has this body, and its cursor stays where it is.
      const { content } = shown.current;
      if (isEqual({ ...next, content }, shown.current)) return;
      shown.current = { ...next, content };
    } else {
      shown.current = next ?? null;
      setBodyCount((count) => count + 1);
    }
    revision.current = next?.revision ?? null;
    setPage(shown.current);
  }, [userId, pageId]);

  useEffect(() => {
    void refresh();
    return () => {
      reads.current++;
    };
  }, [refresh]);

  useEffect(() => {
    if (!window.eventBus) return;
    const subscription = window.eventBus.subscribe((event) => {
      if (
        event.type === 'workspace.updated' &&
        event.workspace.userId === userId
      )
        void refresh();
    });
    return () => window.eventBus.unsubscribe(subscription);
  }, [userId, refresh]);

  useEffect(() => {
    if (!page?.partialSync) return;
    const timer = window.setInterval(() => void refresh(), 15_000);
    return () => window.clearInterval(timer);
  }, [page?.partialSync, refresh]);

  if (busy) return <p className="m-6 text-sm">Loading shared page…</p>;
  if (!page)
    return (
      <DeletedNotice
        nodeId={pageId}
        onRestore={() => {
          setBusy(true);
          void refresh();
        }}
      >
        <div className="m-6 flex items-center gap-2 text-sm">
          <p role="alert">This page is unavailable.</p>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setBusy(true);
              void refresh();
            }}
          >
            Try again
          </Button>
        </div>
      </DeletedNotice>
    );

  const folderPages = page.pages.filter(
    (child) =>
      page.folderPaths?.[child.id]?.length ||
      (page.partialSync &&
        !page.pagePlacements?.some(({ id }) => id === child.id))
  );
  /** Returns whether the page has been locked in the meantime. */
  const save = async (content: RichTextContent): Promise<boolean> => {
    const saved = await saveSharedPage(
      userId,
      pageId,
      content,
      revision.current,
      shown.current?.editRootId
    );
    revision.current = saved.revision;
    if (shown.current)
      shown.current = { ...shown.current, revision: saved.revision };
    return saved.locked;
  };

  return (
    <SharedDraftsContext.Provider value={holdDraft}>
      <PageExportProvider key={pageId}>
        <article
          className={`mx-auto w-full min-w-0 space-y-6 px-6 py-10 ${page.linkedDatabasePlacements?.length || page.databasePlacements?.some(({ inline }) => inline) ? '' : 'max-w-3xl'}`}
        >
          <PageExport title={page.name} nodeId={pageId}>
            <header
              className="flex flex-wrap items-start justify-between gap-4"
              data-export-exclude
            >
              <div className="min-w-0">
                {page.location && (
                  <p className="mb-1 break-words text-sm text-muted-foreground">
                    {[
                      page.location.spaceName ?? 'Private Space',
                      ...page.location.ancestorNames,
                    ].join(' › ')}
                  </p>
                )}
                <p className="mb-1 text-sm text-muted-foreground">
                  {page.locked
                    ? 'Shared page · Locked'
                    : page.canEdit
                      ? 'Shared page · Can edit'
                      : 'Shared page · View only'}
                </p>
                <h1 className="page-title text-3xl font-semibold">
                  {page.name}
                </h1>
                {!!page.groupSources?.length && (
                  <p className="mt-2 text-xs text-muted-foreground">
                    Group access:{' '}
                    {page.groupSources
                      .map(
                        (source) =>
                          `${source.name} (${shareRoleNames[source.role]})`
                      )
                      .join(', ')}
                    . Other individual or inherited permissions may also apply.
                  </p>
                )}
              </div>
              <div className="flex items-center gap-2">
                <PageExportSettings />
                {page.canEdit && page.editRootId && (
                  <>
                    {!!page.createFolders?.length && (
                      <select
                        aria-label="Add page to"
                        value={destination}
                        onChange={(event) => setDestination(event.target.value)}
                      >
                        <option value="">This page</option>
                        {page.createFolders.map(({ id, name }) => (
                          <option key={id} value={id}>
                            {name}
                          </option>
                        ))}
                      </select>
                    )}
                    <Button
                      disabled={children.busy}
                      onClick={async () => {
                        const parentId = page.createFolders?.some(
                          ({ id }) => id === destination
                        )
                          ? destination
                          : pageId;
                        if (
                          await children.create(
                            page.editRootId!,
                            parentId,
                            'page'
                          )
                        )
                          void refresh();
                      }}
                    >
                      Add page
                    </Button>
                  </>
                )}
                {!page.canEdit && (
                  <Button variant="ghost" onClick={() => void refresh()}>
                    Reload
                  </Button>
                )}
              </div>
            </header>
            {folderPages.length > 0 && (
              <nav
                aria-label="Pages in folders"
                data-export-exclude
                className="my-4 space-y-1 border-y py-3 text-sm"
              >
                <h2 className="font-medium">
                  {page.partialSync ? 'Pages' : 'Pages in folders'}
                </h2>
                {!page.partialSync && (
                  <p className="text-xs text-muted-foreground">
                    Folder access is view only. Other permissions may also
                    apply.
                  </p>
                )}
                <ul className="max-h-56 overflow-y-auto">
                  {folderPages.map((child) => (
                    <li key={child.id}>
                      <Link
                        className="block rounded-md px-2 py-1.5 hover:bg-accent focus-visible:outline-ring [overflow-wrap:anywhere]"
                        to="/workspace/$userId/shared/$pageId"
                        params={{ userId, pageId: child.id }}
                        mask={{
                          to: '/$workspaceId/shared/$pageId',
                          params: { workspaceId, pageId: child.id },
                        }}
                      >
                        <span className="text-muted-foreground">
                          {page.folderPaths?.[child.id]
                            ?.map((folder) => folder.name || 'Untitled')
                            .join(' › ')}{' '}
                          ›
                        </span>{' '}
                        {child.name || 'Untitled'}
                      </Link>
                    </li>
                  ))}
                </ul>
              </nav>
            )}
            <SharedPageDocument
              pageId={pageId}
              content={page.content}
              pages={page.pages}
              pagePlacements={page.pagePlacements}
              databases={page.databases}
              databasePlacements={page.databasePlacements}
              linkedDatabasePlacements={page.linkedDatabasePlacements}
              files={page.files}
              filePlacements={page.filePlacements}
              renderEditor={
                page.canEdit && !unsupported
                  ? (content) => (
                      <SharedPageEditor
                        key={bodyCount}
                        ref={editor}
                        pageId={pageId}
                        content={content}
                        onSave={save}
                        onSaved={() => {
                          if (isOutdated.current) void refresh();
                        }}
                        onLocked={() => void refresh()}
                        onUnsupported={() => setUnsupported(true)}
                      />
                    )
                  : undefined
              }
            />
            {unsupported && (
              <p role="alert" className="text-sm text-muted-foreground">
                Some blocks on this page cannot be edited in the shared view.
              </p>
            )}
          </PageExport>
        </article>
      </PageExportProvider>
    </SharedDraftsContext.Provider>
  );
};
