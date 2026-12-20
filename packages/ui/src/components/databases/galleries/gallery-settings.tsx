import type { LocalDatabaseViewNode } from '@colanode/client/types';
import { ViewFieldSettings } from '@colanode/ui/components/databases/view-field-settings';
import { ViewSettings } from '@colanode/ui/components/databases/view-settings';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

export const GallerySettings = ({ view }: { view: LocalDatabaseViewNode }) => {
  const database = useDatabase();
  const workspace = useWorkspace();
  return (
    <ViewSettings className="max-h-[75vh] overflow-y-auto">
      <div className="flex flex-col gap-1 text-sm">
        <label htmlFor="gallery-cover">Card preview</label>
        <select
          id="gallery-cover"
          className="rounded-md border bg-background p-1"
          value={view.galleryCover ?? 'first-image'}
          disabled={!database.canEdit || database.isLocked}
          onChange={(event) =>
            workspace.collections.nodes.update(view.id, (draft) => {
              if (draft.type !== 'database_view') return;
              const value = event.target.value;
              if (
                value === 'none' ||
                value === 'first-image' ||
                value === 'page-cover'
              )
                draft.galleryCover = value;
            })
          }
        >
          <option value="first-image">First attached image</option>
          <option value="page-cover">Page cover</option>
          <option value="none">None</option>
        </select>
      </div>
      <div className="grid grid-cols-2 gap-2 text-sm">
        <label className="flex flex-col gap-1">
          Image size
          <select
            className="rounded-md border bg-background p-1"
            value={view.galleryCoverSize ?? 'medium'}
            disabled={!database.canEdit || database.isLocked}
            onChange={(event) =>
              workspace.collections.nodes.update(view.id, (draft) => {
                if (draft.type !== 'database_view') return;
                const value = event.target.value;
                if (
                  value === 'small' ||
                  value === 'medium' ||
                  value === 'large'
                )
                  draft.galleryCoverSize = value;
              })
            }
          >
            <option value="small">Small</option>
            <option value="medium">Medium</option>
            <option value="large">Large</option>
          </select>
        </label>
        <label className="flex flex-col gap-1">
          Image fit
          <select
            className="rounded-md border bg-background p-1"
            value={view.galleryCoverAspect ?? 'cover'}
            disabled={!database.canEdit || database.isLocked}
            onChange={(event) =>
              workspace.collections.nodes.update(view.id, (draft) => {
                if (draft.type !== 'database_view') return;
                if (
                  event.target.value === 'contain' ||
                  event.target.value === 'cover'
                )
                  draft.galleryCoverAspect = event.target.value;
              })
            }
          >
            <option value="cover">Fill</option>
            <option value="contain">Fit</option>
          </select>
        </label>
        <label className="flex flex-col gap-1">
          Card layout
          <select
            className="rounded-md border bg-background p-1"
            value={view.galleryCardLayout ?? 'list'}
            disabled={!database.canEdit || database.isLocked}
            onChange={(event) =>
              workspace.collections.nodes.update(view.id, (draft) => {
                if (draft.type !== 'database_view') return;
                if (
                  event.target.value === 'list' ||
                  event.target.value === 'compact'
                )
                  draft.galleryCardLayout = event.target.value;
              })
            }
          >
            <option value="list">List</option>
            <option value="compact">Compact</option>
          </select>
        </label>
      </div>
      <ViewFieldSettings />
    </ViewSettings>
  );
};
