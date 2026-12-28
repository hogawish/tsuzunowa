import { useState } from 'react';

import type { RollupFieldAttributes } from '@colanode/core';
import {
  isRollupComplete,
  RollupSettings,
  RollupSummary,
  type RollupSettingsValue,
} from '@colanode/ui/components/databases/fields/rollup-settings';
import { Button } from '@colanode/ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@colanode/ui/components/ui/dialog';
import { FieldGroup } from '@colanode/ui/components/ui/field';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

export const RollupSettingsDialog = ({
  field,
  onOpenChange,
}: {
  field: RollupFieldAttributes;
  onOpenChange: (open: boolean) => void;
}) => {
  const workspace = useWorkspace();
  const database = useDatabase();
  const canChange = database.canEdit && !database.isLocked;
  const [value, setValue] = useState<RollupSettingsValue>({
    relationFieldId: field.relationFieldId,
    targetFieldId: field.targetFieldId,
    aggregation: field.aggregation ?? 'count',
  });

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            workspace.collections.nodes.update(database.id, (draft) => {
              if (draft.type !== 'database') return;
              const draftField = draft.fields[field.id];
              if (draftField?.type === 'rollup')
                Object.assign(draftField, value);
            });
            onOpenChange(false);
          }}
        >
          <DialogHeader>
            <DialogTitle>Rollup settings</DialogTitle>
            <DialogDescription>
              {field.name} is calculated from the related rows. Only people who
              can see those rows see the result.
            </DialogDescription>
          </DialogHeader>
          <FieldGroup className="py-4">
            {canChange ? (
              <RollupSettings value={value} onChange={setValue} />
            ) : (
              <RollupSummary field={field} />
            )}
          </FieldGroup>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
            >
              {canChange ? 'Cancel' : 'Close'}
            </Button>
            {canChange && (
              <Button
                type="submit"
                disabled={!isRollupComplete(value, database.fields)}
              >
                Save
              </Button>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};
