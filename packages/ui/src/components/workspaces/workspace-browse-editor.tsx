import { isEqual } from 'lodash-es';
import { useRef, useState } from 'react';

import {
  MutationErrorCode,
  type WorkspaceBrowseSaveInput,
} from '@colanode/client/mutations';
import type { BrowseBody } from '@colanode/client/queries';
import type { RichTextContent } from '@colanode/core';
import { SharedPageDocument } from '@colanode/ui/components/pages/shared-page-document';
import { SharedPageEditor } from '@colanode/ui/components/pages/shared-page-editor';
import { Button } from '@colanode/ui/components/ui/button';

export const WorkspaceBrowseEditor = ({
  userId,
  body,
  paused,
  pauseMessage,
  onAccessChanged,
  onClose,
}: {
  userId: string;
  body: BrowseBody;
  paused: boolean;
  pauseMessage: string;
  onAccessChanged: () => void;
  onClose: () => void;
}) => {
  const revision = useRef(body.revision);
  const pendingSave = useRef<WorkspaceBrowseSaveInput | null>(null);
  const [dirty, setDirty] = useState(false);
  const [unsupported, setUnsupported] = useState(false);

  const submit = async (input: WorkspaceBrowseSaveInput) => {
    const result = await window.colanode.executeMutation(input);
    if (!result.success) {
      if (result.error.code === MutationErrorCode.NodeNotFound)
        onAccessChanged();
      throw new Error(result.error.message);
    }
    revision.current = result.output.revision;
    pendingSave.current = null;
  };

  const save = async (content: RichTextContent) => {
    const previous = pendingSave.current;
    if (previous) {
      // A failed response may follow a committed save. Resolve that exact
      // operation before sending newer text against the next revision.
      await submit(previous);
      if (isEqual(previous.content, content)) return;
    }

    const input: WorkspaceBrowseSaveInput = {
      type: 'workspace.browse.save',
      userId,
      documentId: body.id,
      operationId: crypto.randomUUID(),
      revision: revision.current,
      content,
    };
    pendingSave.current = input;
    await submit(input);
  };

  return (
    <section aria-label="Document editor" className="space-y-3">
      <Button
        variant="outline"
        size="sm"
        onClick={() => {
          if (!dirty || window.confirm('Discard your unsaved changes?')) {
            onClose();
          }
        }}
      >
        {dirty ? 'Discard unsaved changes' : 'Done editing'}
      </Button>
      {paused && <p role="status">{pauseMessage}</p>}
      {unsupported && !paused ? (
        <>
          <p role="status">
            This document contains blocks that cannot be edited here.
          </p>
          <SharedPageDocument pageId={body.id} content={body.content} />
        </>
      ) : (
        <SharedPageDocument
          pageId={body.id}
          content={body.content}
          renderEditor={(content) => (
            <SharedPageEditor
              pageId={body.id}
              content={content}
              onSave={save}
              onUnsupported={() => setUnsupported(true)}
              onDirtyChange={setDirty}
              suspended={paused}
            />
          )}
        />
      )}
    </section>
  );
};
