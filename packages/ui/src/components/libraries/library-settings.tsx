import { eq, useLiveQuery } from '@tanstack/react-db';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { toast } from 'sonner';

import { collections } from '@colanode/ui/collections';
import { Container } from '@colanode/ui/components/layouts/containers/container';
import { LibraryBackups } from '@colanode/ui/components/libraries/library-backups';
import { LibraryCopies } from '@colanode/ui/components/libraries/library-copies';
import { LibraryExport } from '@colanode/ui/components/libraries/library-export';
import { Button } from '@colanode/ui/components/ui/button';
import { Input } from '@colanode/ui/components/ui/input';
import { Separator } from '@colanode/ui/components/ui/separator';
import { WorkspaceSettingsBreadcrumb } from '@colanode/ui/components/workspaces/workspace-settings-breadcrumb';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

const report = (error: unknown) => {
  toast.error(error instanceof Error ? error.message : 'Something went wrong.');
};

const LibraryName = ({ name }: { name: string }) => {
  const [value, setValue] = useState(name);
  const trimmed = value.trim();

  return (
    <form
      className="flex max-w-lg gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        window.colanode
          .library!.rename(trimmed)
          .then(() => toast.success('Workspace renamed'), report);
      }}
    >
      <Input
        aria-label="Name of the workspace"
        value={value}
        onChange={(event) => setValue(event.target.value)}
      />
      <Button type="submit" disabled={!trimmed || trimmed === name}>
        Rename
      </Button>
    </form>
  );
};

/** The settings of a library: its name, and the ways to keep it safe. */
export const LibrarySettings = () => {
  const { userId } = useWorkspace();
  const found = useLiveQuery(
    (q) =>
      q
        .from({ workspaces: collections.workspaces })
        .where(({ workspaces }) => eq(workspaces.userId, userId))
        .select(({ workspaces }) => ({ name: workspaces.name })),
    [userId]
  );
  const backups = useQuery({
    queryKey: ['library', 'backups'],
    queryFn: () => window.colanode.library!.listBackups(),
  });
  const name = found.data?.[0]?.name;

  return (
    <Container type="full" breadcrumb={<WorkspaceSettingsBreadcrumb />}>
      <div className="max-w-4xl space-y-10">
        <div className="space-y-6">
          <div>
            <h2 className="text-2xl font-semibold tracking-tight">General</h2>
            <Separator className="mt-3" />
          </div>
          {name !== undefined && <LibraryName key={userId} name={name} />}
        </div>
        <div className="space-y-6">
          <div>
            <h2 className="text-2xl font-semibold tracking-tight">Copies</h2>
            <Separator className="mt-3" />
          </div>
          <LibraryExport />
          <LibraryCopies />
          <div className="space-y-3">
            <h3 className="font-semibold">Go back to an earlier day</h3>
            <p className="text-sm text-muted-foreground">
              The app keeps a copy of the text for each of the last days it was
              used. The copies are on this device, next to the workspace, so
              they do not help when the device is lost.
            </p>
            {backups.data && (
              <LibraryBackups
                backups={backups.data}
                fate="The workspace as it is now becomes another copy in this list."
                onRestore={(backup) =>
                  window.colanode.library!.restoreBackup(backup).catch(report)
                }
              />
            )}
          </div>
        </div>
      </div>
    </Container>
  );
};
