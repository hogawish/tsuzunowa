import type { JSONContent } from '@tiptap/core';

import type { MutationInput } from '@colanode/client/mutations';
import { EditorNodeTypes, generateId, IdType } from '@colanode/core';

/**
 * Whether a change may be asked for again when its answer was lost.
 *
 * - `freely`: doing it twice is the same as doing it once.
 * - `if-unfinished`: only when it was not done. Others may have changed the
 *   same thing since, and it would take that back.
 * - `never`: the server does it, and may have done it.
 */
export type Repeat = 'freely' | 'if-unfinished' | 'never';

const repeats: Partial<Record<MutationInput['type'], Repeat>> = {
  'browser.storage.clear': 'freely',
  'chat.create': 'freely',
  'database.ahead.fetch': 'freely',
  'document.update': 'freely',
  'file.ahead.fetch': 'freely',
  'file.download': 'freely',
  'invitee.search': 'freely',
  'kept.value.forget': 'freely',
  'metadata.delete': 'freely',
  'metadata.update': 'freely',
  'node.ahead.fetch': 'freely',
  'node.duplicate.prepare': 'freely',
  'node.interaction.opened': 'freely',
  'node.interaction.seen': 'freely',
  'server.sync': 'freely',
  'tab.create': 'freely',
  'tab.delete': 'freely',
  'tab.update': 'freely',
  'temp.file.create': 'freely',
  'undone.changes.clear': 'freely',
  'workspace.browse.pin': 'freely',

  'avatar.upload': 'if-unfinished',
  'board.card.reorder': 'if-unfinished',
  'canvas.update': 'if-unfinished',
  'database.options.add': 'if-unfinished',
  'file.create': 'if-unfinished',
  'message.create': 'if-unfinished',
  'node.collaborator.create': 'if-unfinished',
  'node.collaborator.delete': 'if-unfinished',
  'node.collaborator.update': 'if-unfinished',
  'node.create': 'if-unfinished',
  'node.delete': 'if-unfinished',
  'node.duplicate': 'if-unfinished',
  'node.reaction.create': 'if-unfinished',
  'node.reaction.delete': 'if-unfinished',
  'node.update': 'if-unfinished',
  'record.field.set': 'if-unfinished',
  'record.fields.set': 'if-unfinished',
  'space.child.archive': 'if-unfinished',
  'space.child.reorder': 'if-unfinished',
  'table.order.update': 'if-unfinished',
};

/** Requests of the types above that only read. */
const readActions: Partial<Record<MutationInput['type'], string[]>> = {
  'content.review': ['list'],
  'field.change': ['preview', 'status'],
  'node.archive': ['open', 'preview'],
  'node.move': ['list', 'preview'],
  'notion.migration': [
    'connections',
    'report',
    'run',
    'runs',
    'sync.settings',
    'sync.storage',
    'sync.target',
    'sync.targets',
  ],
  'page.share': [
    'download-static-site',
    'list',
    'list-space-references',
    'list-static-sites',
    'list-user',
    'preview-folder-descendants',
    'read',
    'read-database',
    'read-export',
    'read-linked-database',
    'read-static-site',
  ],
  'space.invitation': ['list'],
};

export const getRepeat = (input: MutationInput): Repeat => {
  // Only puts a job into the local queue.
  if (input.type === 'notion.migration' && input.action === 'zip-log.schedule')
    return 'if-unfinished';
  const action =
    input.type === 'content.review'
      ? input.operation.action
      : 'action' in input
        ? input.action
        : undefined;
  if (action && readActions[input.type]?.includes(action)) return 'freely';
  return repeats[input.type] ?? 'never';
};

const collectTempFiles = (content: JSONContent): string[] => [
  ...(content.type === EditorNodeTypes.TempFile && content.attrs?.id
    ? [content.attrs.id as string]
    : []),
  ...(content.content ?? []).flatMap(collectTempFiles),
];

/** Names what a change creates, so that asking again creates the same. */
export const nameCreated = <T extends MutationInput>(input: T): T => {
  if (input.type === 'file.create')
    return { ...input, fileId: input.fileId ?? generateId(IdType.File) };
  if (input.type === 'message.create')
    return {
      ...input,
      messageId: input.messageId ?? generateId(IdType.Message),
      fileIds:
        input.fileIds ??
        Object.fromEntries(
          collectTempFiles(input.content).map((id) => [
            id,
            generateId(IdType.File),
          ])
        ),
    };
  return input;
};
