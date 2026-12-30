import { isFormula, type RollupFieldAttributes } from '@colanode/core';
import { FormulaSettingsDialog } from '@colanode/ui/components/databases/fields/formula-settings-dialog';
import { RollupSettingsDialog } from '@colanode/ui/components/databases/fields/rollup-settings-dialog';

/** Shows how a rollup or a formula is calculated, and lets editors change it. */
export const CalculationDialog = ({
  field,
  onOpenChange,
}: {
  field: RollupFieldAttributes;
  onOpenChange: (open: boolean) => void;
}) =>
  isFormula(field) ? (
    <FormulaSettingsDialog field={field} onOpenChange={onOpenChange} />
  ) : (
    <RollupSettingsDialog field={field} onOpenChange={onOpenChange} />
  );
