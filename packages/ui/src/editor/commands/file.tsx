import { FilePlus } from 'lucide-react';
import { toast } from 'sonner';

import { EditorCommand } from '@colanode/client/types';
import { BEGUN_EARLIER } from '@colanode/ui/editor/unsaved-block';
import { addFiles, addFileToPage } from '@colanode/ui/lib/add-files';
import { openFileDialog } from '@colanode/ui/lib/files';

export const FileCommand: EditorCommand = {
  key: 'file',
  name: 'File',
  description: 'Insert a nested file',
  keywords: ['file', 'image', 'video', 'audio'],
  icon: FilePlus,
  disabled: false,
  async handler({ editor, range, context }) {
    if (context == null) {
      return;
    }

    const { userId, documentId } = context;
    const result = await openFileDialog();

    if (result.type === 'success') {
      // What was typed to get here is replaced once.
      let isFirst = true;
      await addFiles(result.files, (tempFile) =>
        addFileToPage(editor, { userId, documentId }, tempFile, (block) => {
          const chain = editor.chain().setMeta(BEGUN_EARLIER, true).focus();
          if (isFirst) chain.deleteRange(range);
          isFirst = false;
          return chain.insertContent(block).run();
        })
      );
    } else if (result.type === 'error') {
      toast.error(result.error);
    }
  },
};
