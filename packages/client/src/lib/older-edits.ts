import { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import {
  BODY_FORM,
  createDebugger,
  DocumentContent,
  richTextContentSchema,
  UpdateDocumentMutationData,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';

const debug = createDebugger('desktop:service:document');

/**
 * Edits of bodies that a version before this one made, and that were not sent
 * yet, are written again in the form of this version. The server would keep them
 * waiting where someone else has written in the new form since.
 */
export const renewOlderEdits = async (
  workspace: WorkspaceService
): Promise<void> => {
  const queued = await workspace.database
    .selectFrom('mutations')
    .select(['id', 'data'])
    .where('type', '=', 'document.update')
    .orderBy('id', 'asc')
    .execute();
  const byDocument = new Map<string, Queued[]>();
  for (const { id, data } of queued) {
    const edit = { id, data: JSON.parse(data) as UpdateDocumentMutationData };
    const edits = byDocument.get(edit.data.documentId) ?? [];
    byDocument.set(edit.data.documentId, [...edits, edit]);
  }

  for (const [documentId, edits] of byDocument) {
    if (edits.every(({ data }) => (data.form ?? 0) >= BODY_FORM)) continue;
    try {
      await renewEdits(workspace, documentId, edits);
    } catch (error) {
      // They stay as they are, and are looked at again at the next start.
      debug(`Could not renew the edits of ${documentId}: ${error}`);
    }
  }
};

type Queued = { id: string; data: UpdateDocumentMutationData };

const renewEdits = async (
  workspace: WorkspaceService,
  documentId: string,
  edits: Queued[]
): Promise<void> => {
  const { database } = workspace;
  const stored = await database
    .selectFrom('document_states')
    .select('state')
    .where('id', '=', documentId)
    .executeTakeFirst();
  const updates = await database
    .selectFrom('document_updates')
    .select(['id', 'data'])
    .where('document_id', '=', documentId)
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute();

  const queued = new Map(edits.map((edit) => [edit.data.updateId, edit]));
  const written = new YDoc(stored?.state, documentId);
  const renewed = new YDoc(stored?.state, documentId);
  const results: { edit: Queued; update: Uint8Array | null }[] = [];
  let unusable: UpdateDocumentMutationData | undefined;
  for (const { id, data } of updates) {
    const edit = queued.get(id);
    if (!edit) {
      // The server has it, and builds on it as it is.
      if (results.length > 0) throw new Error('An edit in between was sent');
      written.applyUpdate(data);
      renewed.applyUpdate(data);
      continue;
    }
    if (written.applyEdit(data, edit.data.form) !== 'applied') {
      unusable = edit.data;
      break;
    }
    // An edit after a renewed one builds on what is not there any more.
    if (results.length === 0 && (edit.data.form ?? 0) >= BODY_FORM) {
      renewed.applyUpdate(data);
      continue;
    }
    results.push({
      edit,
      update: renewed.update(
        richTextContentSchema,
        written.getObject<DocumentContent>()
      ),
    });
  }

  await database.transaction().execute(async (trx) => {
    for (const { edit, update } of results) {
      if (!update) {
        await trx
          .deleteFrom('document_updates')
          .where('id', '=', edit.data.updateId)
          .execute();
        await trx.deleteFrom('mutations').where('id', '=', edit.id).execute();
        continue;
      }
      await trx
        .updateTable('document_updates')
        .set({ data: update })
        .where('id', '=', edit.data.updateId)
        .execute();
      const data: UpdateDocumentMutationData = {
        ...edit.data,
        data: encodeState(update),
        form: BODY_FORM,
      };
      await trx
        .updateTable('mutations')
        .set({ data: JSON.stringify(data) })
        .where('id', '=', edit.id)
        .execute();
    }
  });

  // Made on a page that did not show all of it. It is kept for the person, who
  // is told about it like about an edit that the server refused.
  if (unusable) await workspace.documents.revertDocumentUpdate(unusable);
};
