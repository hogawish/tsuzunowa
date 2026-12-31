import { usePacedMutations } from '@tanstack/react-db';

import { LocalNode } from '@colanode/client/types';
import { FieldAttributes } from '@colanode/core';
import { Input } from '@colanode/ui/components/ui/input';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useTextBox } from '@colanode/ui/hooks/use-text-box';
import { applyNodeTransaction } from '@colanode/ui/lib/nodes';
import { saveWhileTyping } from '@colanode/ui/lib/typing-saves';

interface FieldRenameInputProps {
  field: FieldAttributes;
}

export const FieldRenameInput = ({ field }: FieldRenameInputProps) => {
  const workspace = useWorkspace();
  const database = useDatabase();

  const mutate = usePacedMutations<(current: string) => string, LocalNode>({
    onMutate: (edit) => {
      workspace.collections.nodes.update(database.id, (draft) => {
        if (draft.type !== 'database') {
          return;
        }

        const fieldAttributes = draft.fields[field.id];
        if (!fieldAttributes) {
          return;
        }

        fieldAttributes.name = edit(fieldAttributes.name);
      });
    },
    mutationFn: async ({ transaction }) => {
      await applyNodeTransaction(workspace.userId, transaction);
    },
    strategy: saveWhileTyping(),
  });

  const box = useTextBox({ value: field.name, onEdit: mutate });

  return (
    <div className="w-full p-1">
      <Input {...box} readOnly={!database.canEdit || database.isLocked} />
    </div>
  );
};
