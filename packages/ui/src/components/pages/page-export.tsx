import { FileOutput, Settings } from 'lucide-react';
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { getIdType, IdType } from '@colanode/core';
import { NotionTransfer } from '@colanode/ui/components/pages/notion-transfer';
import { StaticSiteExport } from '@colanode/ui/components/pages/static-site-export';
import { TsuzunowaExport } from '@colanode/ui/components/pages/tsuzunowa-export';
import { Button } from '@colanode/ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@colanode/ui/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@colanode/ui/components/ui/dropdown-menu';
import { useHasServer } from '@colanode/ui/contexts/server';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { buildNotionMediaPageZip } from '@colanode/ui/lib/notion-media-export';
import { downloadNotionZip } from '@colanode/ui/lib/notion-page-export';
import { buildNotionTreeZip } from '@colanode/ui/lib/notion-tree-export';
import {
  buildPageExport,
  downloadPageHtml,
} from '@colanode/ui/lib/page-export';
import { createExportReader } from '@colanode/ui/lib/transfer/client';

const ExportContext = createContext<{
  open: boolean;
  setOpen: (open: boolean) => void;
} | null>(null);

// One controller per node container keeps the settings menu and body together,
// including when a database and a record modal are open at the same time.
export const PageExportProvider = ({ children }: { children: ReactNode }) => {
  const [open, setOpen] = useState(false);
  return (
    <ExportContext.Provider value={{ open, setOpen }}>
      {children}
    </ExportContext.Provider>
  );
};

export const PageExportMenuItem = () => {
  const controller = useContext(ExportContext);
  if (!controller) return null;
  return (
    <DropdownMenuItem onSelect={() => controller.setOpen(true)}>
      <FileOutput className="size-4" />
      Export page
    </DropdownMenuItem>
  );
};

// Shared pages have no normal NodeSettings toolbar, so provide the same gear
// entry there. Ordinary page/record/database containers use their existing gear.
export const PageExportSettings = () => (
  <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <Button variant="ghost" size="icon" aria-label="Page settings">
        <Settings className="size-4" />
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end">
      <PageExportMenuItem />
    </DropdownMenuContent>
  </DropdownMenu>
);

export const PageExport = ({
  title,
  children,
  nodeId,
}: {
  title: string;
  children: ReactNode;
  nodeId?: string;
}) => {
  const { userId, accountId, workspaceId } = useWorkspace();
  // The server reads everything below a page, for the exports that include it.
  const hasServer = useHasServer();
  const body = useRef<HTMLDivElement>(null);
  const preview = useRef<HTMLIFrameElement>(null);
  const controller = useContext(ExportContext);
  const [localOpen, setLocalOpen] = useState(false);
  const open = controller?.open ?? localOpen;
  const setOpen = controller?.setOpen ?? setLocalOpen;
  const [busy, setBusy] = useState(false);
  const [html, setHtml] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [includeChildren, setIncludeChildren] = useState(hasServer);
  const [waiting, setWaiting] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const running = useRef<AbortController | null>(null);
  // The same component may go on to show another page.
  useEffect(() => () => running.current?.abort(), [nodeId]);
  const reader = useMemo(
    () => createExportReader(userId, accountId, setWaiting),
    [userId, accountId]
  );
  useEffect(() => {
    if (open) {
      setHtml(null);
      setError(null);
      setReady(false);
    }
  }, [open]);
  const run = async (
    failed: string,
    work: (signal: AbortSignal) => Promise<void>
  ) => {
    const controller = new AbortController();
    running.current = controller;
    setBusy(true);
    setExporting(true);
    setError(null);
    try {
      await work(controller.signal);
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(cause instanceof Error ? cause.message : failed);
    } finally {
      running.current = null;
      setExporting(false);
      setBusy(false);
      setProgress(null);
    }
  };
  const buildTree = () =>
    run('Could not export this hierarchy.', async (signal) => {
      if (!nodeId) return;
      setProgress(0);
      const result = await buildNotionTreeZip(nodeId, {
        read: reader.read,
        resolveImage: reader.readFile,
        resolveIcon: reader.readIcon,
        sourceUrl: (id) =>
          new URL(
            `/${encodeURIComponent(workspaceId)}/${encodeURIComponent(id)}`,
            window.location.origin
          ).href,
        onProgress: setProgress,
        signal,
      });
      downloadNotionZip(result.bytes, title);
    });
  const build = (format: 'html' | 'pdf' | 'notion') =>
    run('Could not export this page.', async (signal) => {
      if (!body.current) return;
      setReady(false);
      const resolveImage = (id: string) => reader.readFile(id, signal);
      const result = await buildPageExport(body.current, title, {
        resolveImage,
        resolveIcon: (id) => reader.readIcon(id, signal),
        includeAttachments: format === 'notion',
        canDownload: reader.canDownload,
      });
      const zip =
        format === 'notion' &&
        (await buildNotionMediaPageZip(result, title, resolveImage));
      signal.throwIfAborted();
      if (zip) downloadNotionZip(zip, title);
      else if (format === 'html') downloadPageHtml(result, title);
      else setHtml(result);
    });
  return (
    <>
      <div ref={body} className="min-w-0">
        {children}
      </div>
      <Dialog
        open={open}
        onOpenChange={(value) => {
          if (!busy) setOpen(value);
        }}
      >
        <DialogContent
          className={
            html
              ? 'sm:max-w-4xl max-h-[90vh] overflow-y-auto'
              : 'max-h-[90vh] overflow-y-auto'
          }
          onEscapeKeyDown={(event) => {
            if (busy) event.preventDefault();
          }}
          onPointerDownOutside={(event) => {
            if (busy) event.preventDefault();
          }}
        >
          <DialogHeader>
            <DialogTitle>Export page</DialogTitle>
            <DialogDescription>
              HTML / PDF include this page and its images. Import the Notion ZIP
              via Notion’s Import → ZIP. Database views, relations, permissions
              and history are not preserved in ZIP. ZIP includes original body
              attachments.{' '}
              {hasServer
                ? 'Notion may import video, audio and PDFs as links; use direct transfer for native media blocks.'
                : 'Pages inside this one are not included. To keep the whole workspace, export it in the settings.'}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-wrap gap-2">
            <Button disabled={busy} onClick={() => void build('html')}>
              Download HTML
            </Button>
            <Button
              disabled={busy}
              variant="outline"
              onClick={() => void build('pdf')}
            >
              PDF preview
            </Button>
            <Button
              disabled={busy}
              variant="outline"
              onClick={() =>
                void (includeChildren && nodeId ? buildTree() : build('notion'))
              }
            >
              Notion ZIP
            </Button>
            {html && (
              <Button
                disabled={!ready || busy}
                onClick={() => {
                  preview.current?.contentWindow?.focus();
                  preview.current?.contentWindow?.print();
                }}
              >
                Print / Save as PDF
              </Button>
            )}
          </div>
          {hasServer && nodeId && (
            <div className="space-y-2 text-sm">
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={includeChildren}
                  disabled={busy}
                  onChange={(event) => setIncludeChildren(event.target.checked)}
                />
                Include subpages &amp; databases in Notion ZIP
              </label>
              <p className="text-muted-foreground">
                {includeChildren
                  ? 'Uses synced content and all readable descendant rows. Wait for edits to sync first. Databases are CSV with linked row bodies and attachments.'
                  : 'This page and its body attachments. Child pages remain links; embedded databases include displayed rows.'}
              </p>
            </div>
          )}
          {busy && (
            <p role="status">
              Preparing export…
              {progress !== null ? ` ${progress} pages read.` : ''}
              {waiting && ` ${waiting}`}
            </p>
          )}
          {exporting && (
            <Button
              variant="ghost"
              className="justify-self-start"
              onClick={() => running.current?.abort()}
            >
              Stop
            </Button>
          )}
          {error && <p role="alert">{error}</p>}
          {hasServer && nodeId && open && (
            <StaticSiteExport nodeId={nodeId} disabled={busy} />
          )}
          {hasServer &&
            nodeId &&
            open &&
            getIdType(nodeId) !== IdType.Record && (
              <TsuzunowaExport
                nodeId={nodeId}
                title={title}
                disabled={busy}
                onBusy={setBusy}
              />
            )}
          {hasServer && nodeId && open && (
            <NotionTransfer nodeId={nodeId} disabled={busy} onBusy={setBusy} />
          )}
          {html && (
            <iframe
              ref={preview}
              title="Page export preview"
              className="h-[60vh] w-full rounded border bg-white"
              sandbox="allow-same-origin allow-modals"
              srcDoc={html}
              onLoad={() => {
                const images = Array.from(
                  preview.current?.contentDocument?.images ?? []
                );
                if (
                  images.some(
                    (image) => !image.complete || image.naturalWidth === 0
                  )
                ) {
                  setError(
                    'An image could not be displayed in the PDF preview. Please check the image format and try again.'
                  );
                  setReady(false);
                } else setReady(true);
              }}
            />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
};
