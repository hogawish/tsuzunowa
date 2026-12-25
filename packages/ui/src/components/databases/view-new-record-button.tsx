import { Plus } from 'lucide-react';

import { Button } from '@colanode/ui/components/ui/button';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';

/** Adds a record and opens it, from the same place in every layout. */
export const ViewNewRecordButton = () => {
  const database = useDatabase();
  const view = useDatabaseView();

  if (!database.canCreateRecord || database.shared) {
    return null;
  }

  return (
    <Button
      type="button"
      size="sm"
      data-export-exclude
      title="Add a record and open it"
      // The buttons next to it stay hidden until the pointer is on the view.
      className="visible my-0.5 ml-1 h-7 gap-1 px-2 has-[>svg]:px-2"
      onClick={() => view.createRecord()}
    >
      <Plus aria-hidden className="size-4" />
      New
    </Button>
  );
};
