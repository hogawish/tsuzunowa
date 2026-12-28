import { Database, Folder, Plus, StickyNote } from 'lucide-react';
import { useState } from 'react';

import type { LocalFolderNode } from '@colanode/client/types';
import { DatabaseCreateDialog } from '@colanode/ui/components/databases/database-create-dialog';
import { FolderCreateDialog } from '@colanode/ui/components/folders/folder-create-dialog';
import { PageCreateDialog } from '@colanode/ui/components/pages/page-create-dialog';
import { Button } from '@colanode/ui/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@colanode/ui/components/ui/dropdown-menu';

const kinds = [
  { label: 'Page', Icon: StickyNote, CreateDialog: PageCreateDialog },
  { label: 'Database', Icon: Database, CreateDialog: DatabaseCreateDialog },
  { label: 'Folder', Icon: Folder, CreateDialog: FolderCreateDialog },
];

/** Makes a page, database or folder in this folder. */
export const FolderAddMenu = ({ folder }: { folder: LocalFolderNode }) => {
  const [label, setLabel] = useState<string>();
  const kind = kinds.find((kind) => kind.label === label);
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="outline">
            <Plus className="mr-2 size-4" /> Add
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          {kinds.map(({ label, Icon }) => (
            <DropdownMenuItem key={label} onSelect={() => setLabel(label)}>
              <Icon className="size-4" /> {label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      {kind && (
        <kind.CreateDialog
          spaceId={folder.rootId}
          parentId={folder.id}
          open
          onOpenChange={(open) => {
            if (!open) setLabel(undefined);
          }}
        />
      )}
    </>
  );
};
