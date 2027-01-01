import { useMemo, useRef, useState } from 'react';

import { NodeLink } from '@colanode/ui/components/nodes/node-link';
import { Button } from '@colanode/ui/components/ui/button';
import { Checkbox } from '@colanode/ui/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@colanode/ui/components/ui/dialog';
import { useHasServer } from '@colanode/ui/contexts/server';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import {
  importNotionPlan,
  notionZipPreviewReport,
  previewNotionZip,
  type NotionImportPlan,
  type NotionImportMapping,
} from '@colanode/ui/lib/notion-import';
import { isTransferArchive } from '@colanode/ui/lib/transfer/read';

export const NotionImportDialog = ({
  parentId,
  onClose,
}: {
  parentId: string;
  onClose: () => void;
}) => {
  const { userId, accountId, workspaceId } = useWorkspace();
  const hasServer = useHasServer();
  const [plan, setPlan] = useState<NotionImportPlan | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState('');
  const [root, setRoot] = useState<string | null>(null);
  const [complete, setComplete] = useState(false);
  const [createWrapper, setCreateWrapper] = useState(true);
  const [mappings, setMappings] = useState<NotionImportMapping[]>([]);
  const logIds = useRef(new Map<string, string>());
  const [logsSaved, setLogsSaved] = useState(false);
  const [logsQueued, setLogsQueued] = useState(false);
  const [missingIcons, setMissingIcons] = useState<string[]>([]);
  const saveLogs = async (items: NotionImportMapping[]) => {
    for (const databaseId of new Set(items.map((item) => item.databaseId))) {
      const entries = items
        .filter((item) => item.databaseId === databaseId)
        .map(({ databaseId: _, ...entry }) => entry);
      for (let offset = 0; offset < entries.length; offset += 100) {
        const result = await window.colanode.executeMutation({
          type: 'notion.migration',
          userId,
          action: 'zip-records',
          databaseId,
          runId: logIds.current.get(databaseId),
          entries: entries.slice(offset, offset + 100),
        });
        if (!result.success) throw new Error(result.error.message);
        if (result.output.id) logIds.current.set(databaseId, result.output.id);
      }
    }
    setLogsSaved(true);
  };
  const hierarchy = useMemo(
    () =>
      plan &&
      JSON.stringify(
        plan.items.map(({ path, name, parent }) => ({
          file: path,
          title: name,
          parent,
        }))
      ),
    [plan]
  );
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent
        className="max-h-[90vh] overflow-y-auto"
        onEscapeKeyDown={(event) => {
          if (busy) event.preventDefault();
        }}
        onPointerDownOutside={(event) => {
          if (busy) event.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>Import from Notion</DialogTitle>
          <DialogDescription>
            Export from Notion as HTML or Markdown &amp; CSV, including
            subpages, then select the ZIP. Import into a new “Notion import”
            page or directly into this location. Existing pages are not
            replaced.
          </DialogDescription>
        </DialogHeader>
        <input
          aria-label="Notion export ZIP"
          type="file"
          accept=".zip,application/zip"
          disabled={busy || !!root}
          onChange={async (event) => {
            const file = event.target.files?.[0];
            setPlan(null);
            setError(null);
            if (!file) return;
            setBusy(true);
            try {
              if (file.size > 256 * 1024 * 1024)
                throw new Error('ZIP must be smaller than 256 MB.');
              const bytes = new Uint8Array(await file.arrayBuffer());
              if (isTransferArchive(bytes))
                throw new Error(
                  'This is a Tsuzunowa file. Use “Import from Tsuzunowa” in the same menu.'
                );
              setPlan(previewNotionZip(bytes));
            } catch (cause) {
              setError(
                cause instanceof Error
                  ? cause.message
                  : 'Could not inspect ZIP.'
              );
            } finally {
              setBusy(false);
            }
          }}
        />
        {plan && (
          <div className="space-y-2 text-sm">
            <label className="flex items-start gap-2">
              <Checkbox
                checked={createWrapper}
                disabled={busy || !!root}
                onCheckedChange={(checked) =>
                  setCreateWrapper(checked === true)
                }
              />
              Create a “Notion import” parent page
            </label>
            {!createWrapper && (
              <p className="text-muted-foreground">
                Top-level items will be created directly here. Their nested
                hierarchy and internal links will be preserved.
              </p>
            )}
            <p data-notion-import-hierarchy={hierarchy}>
              {plan.items.filter((item) => item.kind === 'page').length} pages ·{' '}
              {plan.items.filter((item) => item.kind === 'database').length}{' '}
              databases ·{' '}
              {plan.items.filter((item) => item.kind === 'record').length} rows
              · {plan.images.length} images
              {plan.linkedDatabaseViews > 0 &&
                ` · ${plan.linkedDatabaseViews} linked database views`}
              {plan.attachments.some((file) => file.subtype !== 'image') && (
                <>
                  {' '}
                  ·{' '}
                  {
                    plan.attachments.filter((file) => file.subtype !== 'image')
                      .length
                  }{' '}
                  attachments
                </>
              )}
            </p>
            {plan.attachments.length > 0 && (
              <details>
                <summary className="cursor-pointer">
                  Included files ({plan.attachments.length})
                </summary>
                <ul className="max-h-40 overflow-auto list-disc pl-5">
                  {plan.attachments.map((file) => (
                    <li key={file.path}>
                      {file.name} · {file.subtype} ·{' '}
                      {(
                        (plan.files[file.path]?.length ?? 0) /
                        1024 /
                        1024
                      ).toFixed(2)}{' '}
                      MB
                    </li>
                  ))}
                </ul>
              </details>
            )}
            <ul className="max-h-40 overflow-auto list-disc pl-5">
              {plan.items.slice(0, 50).map((item) => (
                <li key={item.path}>
                  {item.name} ({item.kind})
                </li>
              ))}
            </ul>
            {plan.warnings.map((warning) => (
              <p key={warning} className="text-muted-foreground">
                {warning}
              </p>
            ))}
            {plan.linkedDatabaseDifferences.length > 0 && (
              <p className="text-muted-foreground">
                {plan.linkedDatabaseDifferences.length} embedded tables will be
                copied. See the report for the affected pages and reasons.
              </p>
            )}
            {plan.databaseEmbedDifferences.length > 0 && (
              <p className="text-muted-foreground">
                {plan.databaseEmbedDifferences.length} embedded database
                settings or links cannot be restored in full. See the report for
                the affected pages and reasons.
              </p>
            )}
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => {
                const report = notionZipPreviewReport(plan, {
                  workspaceId,
                  parentId,
                  createWrapper,
                });
                const url = URL.createObjectURL(
                  new Blob([JSON.stringify(report, null, 2) + '\n'], {
                    type: 'application/json',
                  })
                );
                const link = document.createElement('a');
                link.href = url;
                link.download = 'migration-report.plan.json';
                link.click();
                setTimeout(() => URL.revokeObjectURL(url), 1000);
              }}
            >
              Download migration preview report
            </Button>
            {!root && (
              <Button
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  setError(null);
                  try {
                    await importNotionPlan(plan, {
                      userId,
                      accountId,
                      workspaceId,
                      parentId,
                      createWrapper,
                      onRoot: setRoot,
                      onMappings: setMappings,
                      onLogsQueued: () => setLogsQueued(true),
                      onMissingIcons: setMissingIcons,
                      onProgress: (done, total) =>
                        setProgress(`${done} / ${total}`),
                    });
                    setComplete(true);
                  } catch (cause) {
                    setError(
                      cause instanceof Error ? cause.message : 'Import failed.'
                    );
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Import as new pages
              </Button>
            )}
          </div>
        )}
        {busy && (
          <p role="status">
            {root ? `Importing… ${progress}` : 'Inspecting ZIP…'}
          </p>
        )}
        {error && (
          <p role="alert">
            {error}
            {root
              ? ' Any imported items are retained. Check the destination before importing again.'
              : ''}
          </p>
        )}
        {root && !busy && (
          <p>
            <NodeLink nodeId={root} className="underline" onOpen={onClose}>
              {!createWrapper
                ? 'Open destination'
                : complete
                  ? 'Open imported pages'
                  : 'Open partially imported pages'}
            </NodeLink>
            {complete &&
              (hasServer
                ? ' · Saved locally; syncing to server.'
                : ' · Saved.')}
          </p>
        )}
        {missingIcons.length > 0 && (
          <p className="text-sm text-muted-foreground">
            {missingIcons.length === 1
              ? 'Icons of 1 page were not saved: '
              : `Icons of ${missingIcons.length} pages were not saved: `}
            {missingIcons.slice(0, 5).join(', ')}
            {missingIcons.length > 5 && ', …'}
          </p>
        )}
        {hasServer && root && mappings.length > 0 && (
          <div className="space-y-2 text-sm">
            <p>
              {logsQueued
                ? 'Database ID mappings are queued for server sync and retained without expiry. Open database settings → migration records to confirm receipt, inspect or delete them. Pending records resume when this client is reopened.'
                : logsSaved
                  ? 'Database ID mappings saved on the server without expiry.'
                  : 'Save the database ID mappings after the imported databases finish syncing. These records support later Notion API supplementation.'}
            </p>
            {!logsSaved && !logsQueued && (
              <Button
                variant="outline"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  setError(null);
                  try {
                    await saveLogs(mappings);
                  } catch (cause) {
                    setError(
                      cause instanceof Error
                        ? cause.message
                        : 'Could not save migration records. Wait for sync, then retry.'
                    );
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Save migration records to server
              </Button>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
};
