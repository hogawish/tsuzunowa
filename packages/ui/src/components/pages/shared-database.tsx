import { Link } from '@tanstack/react-router';
import { Fullscreen } from 'lucide-react';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import type { SharedDatabase, SharedPage } from '@colanode/client/mutations';
import type { LocalNode } from '@colanode/client/types';
import type { FieldValue, RollupCell, RollupResults } from '@colanode/core';
import { Database } from '@colanode/ui/components/databases/database';
import { DatabaseViews } from '@colanode/ui/components/databases/database-views';
import {
  SharedRecordDialog,
  SharedRecordDialogHost,
} from '@colanode/ui/components/databases/shared-record-dialog';
import { Container } from '@colanode/ui/components/layouts/containers/container';
import { PageLinkContent } from '@colanode/ui/components/pages/page-link-content';
import { Button } from '@colanode/ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
} from '@colanode/ui/components/ui/dialog';
import {
  useWorkspace,
  WorkspaceContext,
} from '@colanode/ui/contexts/workspace';
import { useCreateSharedChild } from '@colanode/ui/hooks/use-create-shared-child';
import { isRefused } from '@colanode/ui/lib/shared-page-save';
import { createSharedRows } from '@colanode/ui/lib/shared-rows';

type ChildDatabase = NonNullable<SharedPage['databases']>[number];

export const SharedDatabasesContext = createContext<{
  pageId: string;
  databases: ReadonlyMap<string, ChildDatabase>;
} | null>(null);

export const SharedDatabaseBlock = ({
  id,
  inline,
  linked,
}: {
  id?: string;
  inline?: boolean;
  linked?: boolean;
}) => {
  const shared = useContext(SharedDatabasesContext);
  const database = id ? shared?.databases.get(id) : undefined;
  if (shared && id && linked) {
    return (
      <div data-document-block={id} className="my-4 w-full">
        <SharedDatabaseView
          pageId={shared.pageId}
          databaseId={id}
          linked
          named
        />
      </div>
    );
  }
  if (!shared || !database) return null;

  return (
    <div
      data-document-block={database.id}
      className={inline ? 'my-4 w-full' : undefined}
    >
      {inline ? (
        <SharedDatabaseView
          pageId={shared.pageId}
          databaseId={database.id}
          named
        />
      ) : (
        <SharedDatabaseDialog pageId={shared.pageId} database={database} />
      )}
    </div>
  );
};

const SharedDatabaseDialog = ({
  pageId,
  database,
}: {
  pageId: string;
  database: ChildDatabase;
}) => {
  const { userId, workspaceId } = useWorkspace();
  return (
    <Dialog>
      <DialogTrigger asChild>
        <button type="button" className="block w-full text-left">
          <PageLinkContent {...database} />
        </button>
      </DialogTrigger>
      <DialogContent className="max-h-[85dvh] w-[95vw] max-w-none overflow-auto sm:max-w-6xl">
        <div className="flex items-center gap-2 pr-8">
          <Button asChild variant="ghost" size="icon">
            <Link
              to="/workspace/$userId/shared/$pageId/database/$databaseId"
              params={{ userId, pageId, databaseId: database.id }}
              mask={{
                to: '/$workspaceId/shared/$pageId/database/$databaseId',
                params: { workspaceId, pageId, databaseId: database.id },
              }}
              aria-label="Open as full page"
              title="Open as full page"
            >
              <Fullscreen />
            </Link>
          </Button>
          <DialogTitle>{database.name}</DialogTitle>
        </div>
        <SharedDatabaseView pageId={pageId} databaseId={database.id} />
      </DialogContent>
    </Dialog>
  );
};

export const SharedDatabasePage = ({
  pageId,
  databaseId,
  recordId,
  closeRecord,
}: {
  pageId: string;
  databaseId: string;
  recordId?: string;
  closeRecord?: () => void;
}) => (
  <Container type="full">
    <SharedDatabaseView
      pageId={pageId}
      databaseId={databaseId}
      fullPage
      recordId={recordId}
      closeRecord={closeRecord}
    />
  </Container>
);

const SharedDatabaseView = ({
  pageId,
  databaseId,
  linked = false,
  named = false,
  fullPage = false,
  recordId,
  closeRecord,
}: {
  pageId: string;
  databaseId: string;
  linked?: boolean;
  /** Put the name above it, for a database that is a block on a page. */
  named?: boolean;
  fullPage?: boolean;
  recordId?: string;
  closeRecord?: () => void;
}) => {
  const { userId } = useWorkspace();
  const children = useCreateSharedChild(userId);
  const [attempt, setAttempt] = useState(0);
  const readAgain = useRef(() => {});
  const reload = useCallback(() => readAgain.current(), []);
  const [result, setResult] = useState<SharedDatabase | null | undefined>(
    undefined
  );

  useEffect(() => {
    let active = true;
    let timer: number | undefined;
    let reads = 0;
    let canEnd = false;
    let isShown = false;
    setResult(undefined);
    const wait = () => {
      if (canEnd) timer = window.setTimeout(() => void refresh(), 15_000);
    };
    // Without an answer, what is on the screen stays there, and with it the
    // row that is open and what is typed in it.
    const fail = () => {
      if (!isShown) setResult(null);
      wait();
    };
    const refresh = (): Promise<void> => {
      const read = ++reads;
      window.clearTimeout(timer);
      return window.colanode
        .executeMutation({
          type: 'page.share',
          userId,
          pageId,
          ...(linked
            ? { action: 'read-linked-database' as const, blockId: databaseId }
            : { action: 'read-database' as const, databaseId }),
        })
        .then((response) => {
          if (!active || read !== reads) return;
          if (!response.success && !isRefused(response)) return fail();
          const next =
            response.success && response.output.action === 'read-database'
              ? response.output.database
              : null;
          isShown = !!next;
          setResult(next);
          canEnd = !!next?.partialSync;
          wait();
        })
        .catch(() => {
          if (active && read === reads) fail();
        });
    };
    void refresh();
    readAgain.current = () => void refresh();
    // What a share reached is taken off the screen as soon as it ends.
    const subscription = window.eventBus?.subscribe((event) => {
      if (
        canEnd &&
        event.type === 'workspace.updated' &&
        event.workspace.userId === userId
      )
        void refresh();
    });
    return () => {
      active = false;
      window.clearTimeout(timer);
      if (subscription) window.eventBus.unsubscribe(subscription);
    };
  }, [userId, pageId, databaseId, linked, attempt]);

  if (result === undefined) return <p className="text-sm">Loading database…</p>;
  if (!result) {
    return (
      <div className="flex items-center gap-2 text-sm">
        <p role="alert">This database is unavailable.</p>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => setAttempt((value) => value + 1)}
        >
          Try again
        </Button>
      </div>
    );
  }
  return (
    <>
      {fullPage && (
        <h1 className="shared-database-title mb-4 text-3xl font-semibold">
          {result.database.name}
        </h1>
      )}
      {result.editRootId && !result.database.locked && (
        <Button
          size="sm"
          disabled={children.busy}
          onClick={async () => {
            if (
              await children.create(
                result.editRootId!,
                result.database.id,
                'record'
              )
            )
              reload();
          }}
        >
          Add row
        </Button>
      )}
      <SharedDatabaseContent
        data={result}
        reload={reload}
        instanceId={linked ? databaseId : undefined}
        named={named}
        recordId={fullPage ? recordId : undefined}
        closeRecord={closeRecord}
      />
    </>
  );
};

/** A server that does not work rollups out says nothing about them. */
const readSharedRollups = ({
  database,
  rollups,
}: SharedDatabase): RollupResults =>
  rollups ?? {
    values: {},
    unavailable: Object.values(database.fields)
      .filter(({ type }) => type === 'rollup')
      .map(({ id }) => id),
  };

const withRollups = (
  fields: Record<string, FieldValue>,
  rollups: Record<string, RollupCell> = {}
): Record<string, FieldValue> => ({
  ...fields,
  ...Object.fromEntries(
    Object.entries(rollups).flatMap<[string, FieldValue]>(([id, { value }]) =>
      typeof value === 'number'
        ? [[id, { type: 'number' as const, value }]]
        : typeof value === 'boolean'
          ? [[id, { type: 'boolean' as const, value }]]
          : typeof value === 'string'
            ? [[id, { type: 'string' as const, value }]]
            : []
    )
  ),
});

const toLocalNodes = (
  data: SharedDatabase,
  rollups: RollupResults
): LocalNode[] =>
  data.nodes.map((node) => ({
    // The rows hold the results as well. Filters and sorts read them there.
    ...(node.type === 'record'
      ? { ...node, fields: withRollups(node.fields, rollups.values[node.id]) }
      : node),
    localRevision: '0',
    serverRevision: data.recordRevisions?.[node.id] ?? '0',
  }));

const SharedDatabaseContent = ({
  data,
  reload,
  instanceId,
  named,
  recordId,
  closeRecord,
}: {
  data: SharedDatabase;
  reload: () => void;
  instanceId?: string;
  named?: boolean;
  recordId?: string;
  closeRecord?: () => void;
}) => {
  const workspace = useWorkspace();
  const rollups = useMemo(() => readSharedRollups(data), [data]);
  const [{ nodes, receive, saved, stored }] = useState(() =>
    createSharedRows(toLocalNodes(data, rollups))
  );
  useEffect(() => {
    receive(toLocalNodes(data, rollups));
  }, [receive, data, rollups]);

  return (
    <WorkspaceContext.Provider
      value={{
        ...workspace,
        collections: {
          ...workspace.collections,
          nodes,
          cleanup: () => nodes.cleanup(),
        },
      }}
    >
      <Database
        database={{ ...data.database, localRevision: '0', serverRevision: '0' }}
        role="viewer"
        shared
        partialShare={
          data.partialSync
            ? {
                rootId: data.database.rootId,
                canEdit: !!data.editRootId,
                reload,
                saved,
                stored,
              }
            : undefined
        }
        rollups={rollups}
      >
        {named && (
          <p className="mb-1 text-sm font-medium">
            {data.database.name || 'Unnamed'}
          </p>
        )}
        <SharedRecordDialogHost>
          <DatabaseViews
            instanceId={instanceId}
            initialViewId={data.initialViewId}
          />
        </SharedRecordDialogHost>
        {recordId && (
          <SharedRecordDialog
            key={recordId}
            recordId={recordId}
            initialOpen
            onClose={closeRecord}
            className="sr-only"
          >
            Open linked record
          </SharedRecordDialog>
        )}
      </Database>
    </WorkspaceContext.Provider>
  );
};
