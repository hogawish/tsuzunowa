import { usePacedMutations } from '@tanstack/react-db';

import { LocalNode } from '@colanode/client/types';
import { Input } from '@colanode/ui/components/ui/input';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useTextBox } from '@colanode/ui/hooks/use-text-box';
import { applyNodeTransaction } from '@colanode/ui/lib/nodes';
import { saveWhileTyping } from '@colanode/ui/lib/typing-saves';

interface ViewRenameInputProps {
  id: string;
  name: string;
  readOnly?: boolean;
}

export const ViewRenameInput = ({
  id,
  name,
  readOnly,
}: ViewRenameInputProps) => {
  const workspace = useWorkspace();

  const mutate = usePacedMutations<(current: string) => string, LocalNode>({
    onMutate: (edit) => {
      workspace.collections.nodes.update(id, (draft) => {
        if (draft.type !== 'database_view') {
          return;
        }

        draft.name = edit(draft.name);
      });
    },
    mutationFn: async ({ transaction }) => {
      await applyNodeTransaction(workspace.userId, transaction);
    },
    strategy: saveWhileTyping(),
  });

  const box = useTextBox({ value: name, onEdit: mutate });

  return (
    <div className="w-full p-1">
      <Input {...box} readOnly={readOnly} />
    </div>
  );
};
