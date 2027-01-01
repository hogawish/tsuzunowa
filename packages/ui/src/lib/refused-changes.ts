import { toast } from 'sonner';

import { mapNodeAttributes } from '@colanode/client/lib';
import type { MutationInput } from '@colanode/client/mutations';
import type { LocalNode, StoredUndoneChange } from '@colanode/client/types';
import {
  BODY_FORM,
  type DocumentContent,
  extractBlockTexts,
  extractDocumentText,
  getNodeModel,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
import {
  type Change,
  compare,
  describeNode,
  reapply,
} from '@colanode/ui/lib/node-changes';

/** What the server refused of one node. It is off the screen already. */
export type RefusedChange = {
  userId: string;
  /** As it was with the changes. */
  node: LocalNode;
  name: string;
  isNew: boolean;
  /** There is nothing left to make the changes to. */
  isGone: boolean;
  changes: Map<string, Change>;
  body?: { changes: Map<string, Change>; content: DocumentContent };
  /** What this device keeps of it. */
  ids: string[];
};

/** What was reported in this window, so that it is not reported twice. */
const reported = new Set<string>();

const clear = (userId: string, ids: string[]) => {
  void window.colanode
    .executeMutation({ type: 'undone.changes.clear', userId, ids })
    .catch(() => {});
};

export const forgetRefused = ({ userId, ids }: RefusedChange) =>
  clear(userId, ids);

const byPath = (changes: Change[]) =>
  new Map(changes.map((change) => [JSON.stringify(change.path), change]));

const emptyBody = (type: DocumentContent['type']) =>
  ({ type, blocks: {} }) as DocumentContent;

const compareBody = (before: DocumentContent | null, after: DocumentContent) =>
  byPath(compare(before ?? emptyBody(after.type), after));

/**
 * Adds what is new to the changes that are on offer. What holds nothing that
 * was written is reported at once. Says whether anything was added.
 */
export const addRefusedChanges = (
  refused: Map<string, RefusedChange>,
  userId: string,
  stored: StoredUndoneChange[]
): boolean => {
  const undeleted: string[] = [];
  const files: string[] = [];
  const gone: string[] = [];
  const settled: string[] = [];
  let isAdded = false;

  for (const { id, change } of stored) {
    if (reported.has(id)) continue;
    reported.add(id);

    if (change.type === 'node.reaction') {
      // It is no longer shown, which says enough.
      settled.push(id);
      continue;
    }
    if (change.type === 'node.delete') {
      undeleted.push(describeNode(change.node));
      settled.push(id);
      continue;
    }
    if (change.type === 'node.undelete') {
      gone.push(describeNode(change.node));
      settled.push(id);
      continue;
    }
    if (change.type === 'node.create' && change.node.type === 'file') {
      // Its bytes are gone, so there is nothing to make it from again.
      files.push(describeNode(change.node));
      settled.push(id);
      continue;
    }

    const node = change.type === 'node.update' ? change.after : change.node;
    const entry: RefusedChange = refused.get(node.id) ?? {
      userId,
      node,
      name: describeNode(change.type === 'node.update' ? change.before : node),
      isNew: false,
      isGone: false,
      changes: new Map(),
      ids: [],
    };
    const next = { ...entry, ids: [...entry.ids, id] };
    if (change.type === 'node.update') {
      next.node = node;
      next.changes = new Map([
        ...entry.changes,
        ...byPath(
          compare(
            mapNodeAttributes(change.before),
            mapNodeAttributes(change.after)
          )
        ),
      ]);
    } else if (change.type === 'document.update') {
      next.body = {
        content: change.after,
        changes: new Map([
          ...(entry.body?.changes ?? []),
          ...compareBody(change.before, change.after),
        ]),
      };
    } else {
      next.node = node;
      next.isNew = change.type === 'node.create';
      next.isGone = change.type === 'node.gone';
      if (change.content)
        next.body = {
          content: change.content,
          changes: compareBody(null, change.content),
        };
    }
    refused.set(node.id, next);
    isAdded = true;
  }

  if (undeleted.length > 0)
    toast.error(
      undeleted.length === 1
        ? `Could not delete ${undeleted[0]}.`
        : 'Some items could not be deleted and are back.'
    );
  if (gone.length > 0)
    toast.error(
      gone.length === 1
        ? `Could not undo deleting ${gone[0]}. The server had already deleted it. You can restore it from Trash.`
        : 'Could not undo deleting some items. The server had already deleted them. You can restore them from Trash.',
      { duration: Infinity, closeButton: true }
    );
  if (files.length > 0)
    toast.error(
      files.length === 1
        ? `Could not add ${files[0]}. Add it again from the original.`
        : 'Some files could not be added. Add them again from the originals.',
      { duration: Infinity, closeButton: true }
    );
  if (settled.length > 0) clear(userId, settled);
  return isAdded;
};

const nodeText = (node: LocalNode): (string | null | undefined)[] => {
  if (node.type === 'record')
    return [
      node.name,
      ...Object.values(node.fields).map((field) =>
        field.type === 'string' || field.type === 'text' ? field.value : null
      ),
    ];
  if (node.type === 'message')
    return [extractBlockTexts(node.id, node.content)];
  return [
    getNodeModel(node.type).extractText(node.id, mapNodeAttributes(node))?.name,
  ];
};

/** What can be read of the changes, for someone who cannot make them again. */
export const refusedText = (refused: RefusedChange[]) =>
  refused
    .map(({ node, body }) =>
      [...nodeText(node), body && extractDocumentText(node.id, body.content)]
        .filter((text) => !!text?.trim())
        .join('\n')
    )
    .filter((text) => text !== '')
    .join('\n\n');

export const copyText = (text: string) => {
  navigator.clipboard.writeText(text).then(
    () => toast.success('Text copied.'),
    () => toast.error('Could not copy the text.')
  );
};

const save = async (input: MutationInput) => {
  const result = await window.colanode.executeMutation(input);
  if (
    !result.success ||
    (result.output as { success?: boolean }).success === false
  )
    throw new Error('Not saved');
};

const readNode = async (userId: string, id: string) => {
  const [node] = await window.colanode.executeQuery({
    type: 'node.list',
    userId,
    filters: [{ field: ['id'], operator: 'eq', value: id }],
    sorts: [],
    limit: 1,
  });
  return node;
};

const readBody = async (userId: string, documentId: string) => {
  const [state, updates] = await Promise.all([
    window.colanode.executeQuery({
      type: 'document.state.get',
      userId,
      documentId,
    }),
    window.colanode.executeQuery({
      type: 'document.updates.list',
      userId,
      documentId,
    }),
  ]);
  const ydoc = new YDoc(state?.state, documentId);
  for (const update of updates) ydoc.applyUpdate(update.data);
  return ydoc;
};

/**
 * Makes the changes again. They go to the worker without passing through the
 * collection, which may not hold the node when the notice is from an earlier
 * visit. What was saved leaves the change, so that a second attempt is only
 * for the rest.
 */
export const tryRefusedAgain = async (
  change: RefusedChange
): Promise<'saved' | 'changed' | 'failed'> => {
  const { userId, node, body } = change;
  if (change.isGone) {
    forgetRefused(change);
    return 'changed';
  }

  let left = 0;
  try {
    let current = await readNode(userId, node.id);
    if (!current && change.isNew) {
      await save({
        type: 'node.create',
        userId,
        nodeId: node.id,
        attributes: mapNodeAttributes(node),
      });
      current = node;
    }
    change.isNew = false;
    if (!current) {
      forgetRefused(change);
      return 'changed';
    }

    if (change.changes.size > 0) {
      const result = reapply(
        mapNodeAttributes(current),
        change.changes.values()
      );
      if (result.open.length > 0)
        await save({
          type: 'node.update',
          userId,
          nodeId: node.id,
          before: mapNodeAttributes(current),
          attributes: result.next,
        });
      left += result.left;
      change.changes = new Map();
    }

    if (body) {
      const ydoc = await readBody(userId, node.id);
      const result = reapply(
        {
          ...emptyBody(body.content.type),
          ...ydoc.getObject<DocumentContent>(),
        },
        body.changes.values()
      );
      left += result.left;
      const schema = getNodeModel(node.type).documentSchema;
      const update =
        schema && result.open.length > 0 && ydoc.update(schema, result.next);
      if (update)
        await save({
          type: 'document.update',
          userId,
          documentId: node.id,
          update: encodeState(update),
          form: BODY_FORM,
        });
    }
  } catch {
    return 'failed';
  }

  forgetRefused(change);
  return left > 0 ? 'changed' : 'saved';
};
