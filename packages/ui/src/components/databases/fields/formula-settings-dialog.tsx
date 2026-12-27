import { useState } from 'react';

import {
  getFormulaType,
  showFormula,
  type FormulaFieldAttributes,
} from '@colanode/core';
import {
  checkFormula,
  FormulaSettings,
  useFormulaLabels,
  type FormulaSettingsValue,
} from '@colanode/ui/components/databases/fields/formula-settings';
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

export const FormulaSettingsDialog = ({
  field,
  onOpenChange,
}: {
  field: FormulaFieldAttributes;
  onOpenChange: (open: boolean) => void;
}) => {
  const workspace = useWorkspace();
  const database = useDatabase();
  const canChange = database.canEdit && !database.isLocked;
  const current = useFormulaLabels();
  // The names in the text are those from when it was opened.
  const [labels] = useState(current);
  const [value, setValue] = useState<FormulaSettingsValue>({
    text: showFormula(field.expression, labels),
    resultType: getFormulaType(field),
  });
  const checked = checkFormula(value.text, database.fields, labels, field.id);

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if ('error' in checked) return;
            workspace.collections.nodes.update(database.id, (draft) => {
              if (draft.type !== 'database') return;
              const draftField = draft.fields[field.id];
              if (draftField?.type === 'rollup')
                draftField.expression = checked.expression;
            });
            onOpenChange(false);
          }}
        >
          <DialogHeader>
            <DialogTitle>Formula</DialogTitle>
            <DialogDescription>
              {field.name} is calculated for every row from its other fields.
              Everybody who sees the result can read the formula.
            </DialogDescription>
          </DialogHeader>
          <FieldGroup className="py-4">
            {canChange ? (
              <FormulaSettings
                value={value}
                onChange={setValue}
                labels={labels}
                fieldId={field.id}
              />
            ) : (
              <p className="rounded-md bg-muted p-3 font-mono text-sm break-words whitespace-pre-wrap">
                {value.text}
              </p>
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
              <Button type="submit" disabled={'error' in checked}>
                Save
              </Button>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};
