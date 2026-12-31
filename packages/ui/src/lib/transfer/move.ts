import { isEqual } from 'lodash-es';

import { MutationErrorCode } from '@colanode/client/mutations';
import { UploadStatus } from '@colanode/client/types';
import {
  FileStatus,
  getIdType,
  getNodeModel,
  IdType,
  richTextContentSchema,
  type Block,
  type NodeAttributes,
  type PageExportSnapshot,
  type RichTextContent,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
import { DownloadRefusedError } from '@colanode/ui/lib/download-refused';
import { wait } from '@colanode/ui/lib/request-limit';

import {
  createExportReader,
  findLocalNodes,
  listNodes,
  matchPeople,
} from './client';
import {
  formatMegabytes,
  transferLimits,
  type TransferManifest,
} from './format';
import { createFixedId } from './ids';
import { readBlockIcon } from './mapping';
import type { LibraryMove, LibraryMoves, MoveProgress } from './moves';
import { planTransfer, type PlannedItem } from './plan';
import type { TransferArchive } from './read';

export type MoveStatus =
  | { step: 'writing' | 'checking'; done: number; total: number }
  | { step: 'sending' | 'removing' }
  | { step: 'waiting'; message: string };

/**
 * What keeps the move from being complete until somebody does something.
 * Everything written stays. Any other error is worth another try by itself.
 */
export class MoveProblemError extends Error {
  constructor(public readonly problems: string[]) {
    super(problems.join('\n'));
  }
}

class ServerAwayError extends Error {
  constructor() {
    super('The server cannot be reached.');
  }
}

const problem = (text: string) => new MoveProblemError([text]);
const titleOf = (name: string) => `“${name || 'Untitled'}”`;
const reasonOf = (cause: unknown) =>
  cause instanceof Error && cause.message ? cause.message : 'Unknown reason.';

/** Decides everything about a move that is not in its file. */
export const planMove = (
  manifest: TransferManifest,
  moveId: string,
  {
    parentId,
    workspaceId,
    people,
  }: Pick<MoveProgress, 'parentId' | 'workspaceId' | 'people'>
) => {
  const newId = createFixedId(`${moveId}:${workspaceId}`, manifest.exportedAt);
  const plan = planTransfer(manifest, {
    parentId,
    workspaceId,
    people: new Map(Object.entries(people)),
    // The library shares no page with a server.
    existing: new Set(),
    newId,
    sourceHasNoAddress: true,
  });
  return { ...plan, fileId: (id: string) => newId(IdType.File, id) };
};
type MovePlan = ReturnType<typeof planMove>;

const plannedIds = (item: PlannedItem, plan: MovePlan) => [
  item.id,
  ...item.views.map((view) => view.id),
  ...item.files.map((file) => plan.fileId(file.id)),
];

/**
 * Who the people of the file are here. A library has nobody but its owner, and
 * that is whoever moves the pages, under whatever address they are known here.
 */
export const movedPeople = (
  people: TransferManifest['people'],
  userId: string,
  users: Parameters<typeof matchPeople>[1]
): MoveProgress['people'] =>
  people.length === 1
    ? { [people[0]!.id]: userId }
    : Object.fromEntries(matchPeople(people, users));

/** What has to be noted before the first page is written. */
export const beginMove = (
  { manifest }: TransferArchive,
  move: LibraryMove,
  choice: Pick<MoveProgress, 'userId' | 'workspaceId' | 'parentId' | 'people'>
): MoveProgress => {
  const plan = planMove(manifest, move.id, choice);
  const root = plan.items[0]!;
  return {
    version: 1,
    ...choice,
    icons: {},
    root: { id: root.id, name: root.source.name },
    ids: plan.items.flatMap((item) => plannedIds(item, plan)),
    begun: 0,
  };
};

// The note is written as a whole, so this is done now and then. After a cut-off,
// the server is asked about at most this many texts that were never begun.
const NOTED_AHEAD = 50;

type Move = {
  moves: LibraryMoves;
  move: LibraryMove;
  accountId: string;
  progress: MoveProgress;
  signal?: AbortSignal;
  onStatus?: (status: MoveStatus) => void;
};

const run = async <T>(
  result: Promise<
    | { success: true; output: T }
    | { success: false; error: { message: string } }
  >
) => {
  const answer = await result;
  if (!answer.success) throw new Error(answer.error.message);
  return answer.output;
};

/** What an item is stored as, once the ids of its uploads are known. */
const finalContent = (
  item: PlannedItem,
  plan: MovePlan,
  icons: Readonly<Record<string, string>>
) => {
  const fileIds = new Map(
    item.files.map((file) => [file.id, plan.fileId(file.id)])
  );
  let attributes: NodeAttributes = item.attributes;
  if (
    'avatar' in attributes &&
    attributes.avatar &&
    getIdType(attributes.avatar) === IdType.Avatar
  ) {
    const { avatar, ...rest } = attributes;
    const icon = icons[avatar!];
    attributes = (icon ? { ...rest, avatar: icon } : rest) as NodeAttributes;
  }
  const cover =
    item.source.kind === 'record' && item.source.coverFileId
      ? fileIds.get(item.source.coverFileId)
      : undefined;
  if (cover && attributes.type === 'record')
    attributes = { ...attributes, coverFileId: cover };

  let blocks: Record<string, Block> | null = null;
  if (item.buildBody) {
    blocks = item.buildBody(fileIds).blocks;
    for (const block of Object.values(blocks)) {
      const image = readBlockIcon(block);
      if (image) block.attrs = { ...block.attrs, icon: icons[image] ?? null };
    }
  }
  return { fileIds, attributes, blocks };
};

const encodeBody = (blocks: Record<string, Block>) =>
  new YDoc().update(richTextContentSchema, { type: 'rich_text', blocks });

/** Uploads the icons once, and notes the ids they got. */
const uploadIcons = async (
  { moves, move, accountId, progress, signal }: Move,
  archive: TransferArchive
) => {
  for (const icon of archive.manifest.icons) {
    if (progress.icons[icon.id]) continue;
    signal?.throwIfAborted();
    const name = `icon.${icon.mimeType.slice(6)}`;
    const bytes = archive.readFile(icon.path) as Uint8Array<ArrayBuffer>;
    try {
      const { id } = await run(
        window.colanode.executeMutation({
          type: 'avatar.upload',
          accountId,
          file: await window.colanode.saveTempFile(
            new File([bytes], name, { type: icon.mimeType })
          ),
        })
      );
      progress.icons[icon.id] = id;
    } catch (cause) {
      throw problem(`An icon could not be uploaded: ${reasonOf(cause)}`);
    }
    await moves.writeProgress(move.id, JSON.stringify(progress));
  }
};

/** Whether the server or this device has the text of a page already. */
const hasBody = async (userId: string, documentId: string) => {
  if (
    await window.colanode.executeQuery({
      type: 'document.get',
      userId,
      documentId,
    })
  )
    return true;
  const presence = await window.colanode.executeQuery({
    type: 'document.presence',
    userId,
    documentId,
  });
  // Writing it without knowing could leave the text there twice.
  if (presence === 'unavailable') throw new ServerAwayError();
  return presence !== 'denied' && presence.revision !== null;
};

/**
 * Finds what the pages are in on this device. When only the server has it, the
 * device has not caught up, and nothing may be decided from what it lacks.
 */
const expectRoot = async ({ userId, root }: MoveProgress) => {
  const [local] = await findLocalNodes(userId, [root.id]);
  if (local) return local;
  const answer = await window.colanode.executeMutation({
    type: 'page.share',
    action: 'read-export',
    pageId: root.id,
    offset: 0,
    reportLimit: true,
    userId,
  });
  if (answer.success)
    throw new Error(
      `${titleOf(root.name)} is still on its way to this device.`
    );
  if (answer.error.code !== MutationErrorCode.NodeNotFound)
    throw new Error(answer.error.message);
  return null;
};

/** Writes what is not there yet. Returns false when the move was cancelled. */
const writeItems = async (
  context: Move,
  archive: TransferArchive,
  plan: MovePlan
): Promise<boolean> => {
  const { moves, move, progress, signal, onStatus } = context;
  const { userId } = progress;
  await uploadIcons(context, archive);

  const here = new Map(
    (await listNodes(userId, progress.ids)).map((node) => [node.id, node])
  );
  // This device can have lost what was written before, while the server has it.
  const begunBefore = progress.begun;
  const begun = plan.items.slice(0, begunBefore);
  if (begunBefore > 0) await expectRoot(progress);
  const lost = begun
    .flatMap((item) => plannedIds(item, plan))
    .filter((id) => !here.has(id));
  if (lost.length > 0)
    for (const node of await findLocalNodes(userId, lost))
      here.set(node.id, node);
  const uploads = new Map(
    (await window.colanode.executeQuery({ type: 'upload.list', userId })).map(
      (upload) => [upload.fileId, upload.status]
    )
  );
  const create = async (nodeId: string, attributes: NodeAttributes) => {
    if (here.has(nodeId)) return;
    try {
      await run(
        window.colanode.executeMutation({
          type: 'node.create',
          userId,
          nodeId,
          attributes,
        })
      );
    } catch (cause) {
      // It can have come from the server in the meantime.
      if ((await listNodes(userId, [nodeId])).length === 0) throw cause;
    }
  };
  const isOnItsWay = (fileId: string) => {
    const node = here.get(fileId);
    if (node?.type !== 'file') return false;
    if (node.status === FileStatus.Ready) return true;
    const upload = uploads.get(fileId);
    return upload !== undefined && upload !== UploadStatus.Failed;
  };

  const total = plan.items.length;
  for (const [position, item] of plan.items.entries()) {
    onStatus?.({ step: 'writing', done: position, total });
    signal?.throwIfAborted();
    if (await moves.isCancelled(move.id)) return false;
    if (position >= progress.begun) {
      progress.begun = Math.min(position + NOTED_AHEAD, total);
      await moves.writeProgress(move.id, JSON.stringify(progress));
    }
    const { attributes, blocks, fileIds } = finalContent(
      item,
      plan,
      progress.icons
    );
    try {
      await create(item.id, attributes);
      for (const view of item.views) await create(view.id, view.attributes);
      for (const file of item.files) {
        const fileId = fileIds.get(file.id)!;
        if (isOnItsWay(fileId)) continue;
        const bytes = archive.readFile(file.path) as Uint8Array<ArrayBuffer>;
        const temp = await window.colanode.saveTempFile(
          new File([bytes], file.name, { type: file.mimeType })
        );
        await run(
          window.colanode.executeMutation({
            type: 'file.create',
            userId,
            parentId: item.id,
            tempFileId: temp.id,
            fileId,
          })
        );
      }
      if (
        blocks &&
        (position >= begunBefore || !(await hasBody(userId, item.id)))
      ) {
        const update = encodeBody(blocks);
        if (update && update.length > transferLimits.bodyBytes)
          throw new Error(
            `The text is ${formatMegabytes(update.length)}, over the ${formatMegabytes(transferLimits.bodyBytes)} one page can be sent with.`
          );
        if (update)
          await run(
            window.colanode.executeMutation({
              type: 'document.update',
              userId,
              documentId: item.id,
              update: encodeState(update),
            })
          );
      }
    } catch (cause) {
      if (signal?.aborted || cause instanceof ServerAwayError) throw cause;
      throw problem(`${titleOf(item.source.name)}: ${reasonOf(cause)}`);
    }
  }
  return true;
};

/** Waits until this device has nothing left to send. */
const untilSent = async (
  { moves, move, accountId, progress, signal }: Move,
  files: ReadonlyMap<string, string>,
  stopWhenCancelled = true
): Promise<boolean> => {
  let failedBefore = new Set<string>();
  for (;;) {
    signal?.throwIfAborted();
    if (stopWhenCancelled && (await moves.isCancelled(move.id))) return false;
    const uploads = (
      await window.colanode.executeQuery({
        type: 'upload.list',
        userId: progress.userId,
      })
    ).filter((upload) => files.has(upload.fileId));
    // Between two tries an upload counts as failed for a moment.
    const failing = uploads.filter(
      (upload) => upload.status === UploadStatus.Failed
    );
    const failed = failing.filter((upload) => failedBefore.has(upload.fileId));
    failedBefore = new Set(failing.map((upload) => upload.fileId));
    if (failed.length > 0)
      throw new MoveProblemError(
        failed.map(
          (upload) =>
            `Attachment ${titleOf(files.get(upload.fileId)!)} could not be sent: ${upload.errorMessage ?? 'Unknown reason.'}`
        )
      );
    const unsent = await window.colanode.executeQuery({
      type: 'account.unsent.changes',
      accountId,
    });
    if (
      unsent?.edits === 0 &&
      uploads.every((upload) => upload.status === UploadStatus.Completed)
    )
      return true;
    await wait(1_000, signal);
  }
};

const storedAttributes = (attributes: NodeAttributes) => {
  const doc = new YDoc();
  doc.update(getNodeModel(attributes.type).attributesSchema, attributes);
  return doc.getObject<NodeAttributes>();
};
const storedBody = (blocks: Record<string, Block>) => {
  const update = encodeBody(blocks);
  if (!update) return {};
  // The server answers with what the schema knows.
  return richTextContentSchema.parse(
    new YDoc(update).getObject<RichTextContent>()
  ).blocks;
};

/** Leaves out what is not set, which not every way of storing keeps apart. */
const plain = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(plain);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, child]) => child !== undefined && child !== null)
      .map(([key, child]) => [key, plain(child)])
  );
};
const same = (a: unknown, b: unknown) => isEqual(plain(a), plain(b));

const sameBytes = (a: Uint8Array, b: Uint8Array) => {
  if (a.length !== b.length) return false;
  for (let position = 0; position < a.length; position++)
    if (a[position] !== b[position]) return false;
  return true;
};

/** The fields as an export shows them. A result nobody can read says less. */
const sameFields = (
  expected: PageExportSnapshot['fields'],
  found: PageExportSnapshot['fields']
) => {
  const ids = Object.keys(expected ?? {});
  return (
    ids.length === Object.keys(found ?? {}).length &&
    ids.every((id) => {
      const field = expected![id]!;
      const other = found![id];
      if (same(field, other)) return true;
      const { type, name, index } = field;
      return type === 'rollup' && same({ id, type, name, index }, other);
    })
  );
};

const compareItem = (
  item: PlannedItem,
  content: ReturnType<typeof finalContent>,
  snapshot: PageExportSnapshot
): string[] => {
  const expected = storedAttributes(content.attributes);
  const transfer = snapshot.transfer;
  const differs: string[] = [];
  if (snapshot.name !== item.source.name || snapshot.kind !== expected.type)
    differs.push('name');
  if (
    ('avatar' in expected ? expected.avatar : undefined) !==
      (transfer?.avatar ?? undefined) ||
    !!('locked' in expected && expected.locked) !== !!transfer?.locked
  )
    differs.push('icon or lock');
  if (expected.type === 'database') {
    if (
      !sameFields(expected.fields, snapshot.fields) ||
      (expected.nameField?.name ?? 'Name') !== snapshot.nameField
    )
      differs.push('columns');
    const views = new Map(transfer?.views?.map((view) => [view.id, view]));
    for (const view of item.views) {
      const { id: _id, ...found } = views.get(view.id) ?? { id: '' };
      if (!same(storedAttributes(view.attributes), found))
        differs.push(`view ${titleOf(view.attributes.name)}`);
    }
  }
  if (
    expected.type === 'record' &&
    (!same(expected.fields, snapshot.values) ||
      expected.coverFileId !== transfer?.coverFileId)
  )
    differs.push('values');
  if (
    content.blocks &&
    !same(storedBody(content.blocks), snapshot.content?.blocks ?? {})
  )
    differs.push('text');
  return differs;
};

/** Reads everything from the server again and holds it against the file. */
const checkItems = async (
  { moves, move, accountId, progress, signal, onStatus }: Move,
  archive: TransferArchive,
  plan: MovePlan
): Promise<boolean> => {
  const { userId } = progress;
  const problems: string[] = [];
  const total = plan.items.length;
  let done = 0;
  const reader = createExportReader(userId, accountId, (message) =>
    onStatus?.(
      message ? { step: 'waiting', message } : { step: 'checking', done, total }
    )
  );
  const children = new Map<string, PlannedItem[]>();
  for (const item of plan.items)
    children.set(item.parentId, [...(children.get(item.parentId) ?? []), item]);

  const root = plan.items[0]!;
  const [local] = await listNodes(userId, [root.id]);
  if (!local)
    throw problem(`${titleOf(root.source.name)} is not in the workspace.`);
  if ((local as { parentId?: string }).parentId !== progress.parentId)
    problems.push(`${titleOf(root.source.name)} was moved to another place.`);

  const missing = new Set<string>();
  for (const [position, item] of plan.items.entries()) {
    done = position;
    onStatus?.({ step: 'checking', done, total });
    if (await moves.isCancelled(move.id)) return false;
    const title = titleOf(item.source.name);
    if (missing.has(item.parentId)) missing.add(item.id);
    if (missing.has(item.id)) {
      problems.push(`${title} is not on the server.`);
      continue;
    }
    const content = finalContent(item, plan, progress.icons);
    try {
      const snapshot = await reader.read(item.id, 0, signal);
      const listed = new Set(snapshot.children.map((child) => child.id));
      for (let offset = snapshot.nextOffset; offset !== null; ) {
        const next = await reader.read(item.id, offset, signal);
        for (const child of next.children) listed.add(child.id);
        offset = next.nextOffset;
      }
      for (const child of children.get(item.id) ?? [])
        if (!listed.has(child.id)) missing.add(child.id);
      const differs = compareItem(item, content, snapshot);
      if (differs.length > 0)
        problems.push(`${title} is different there: ${differs.join(', ')}.`);
      const shown = new Map(
        snapshot.transfer?.files.map((file) => [file.id, file])
      );
      for (const file of item.files) {
        const id = content.fileIds.get(file.id)!;
        const found = shown.get(id);
        const blob = await reader.readFile(id, signal);
        if (
          (found && (found.name !== file.name || found.size !== file.size)) ||
          !sameBytes(
            new Uint8Array(await blob.arrayBuffer()),
            archive.readFile(file.path)
          )
        )
          problems.push(
            `Attachment ${titleOf(file.name)} of ${title} is different there.`
          );
      }
    } catch (cause) {
      if (signal?.aborted) throw cause;
      const reason = `${title} could not be checked: ${reasonOf(cause)}`;
      if (cause instanceof DownloadRefusedError) throw problem(reason);
      throw new Error(reason);
    }
  }
  if (problems.length > 0) throw new MoveProblemError(problems);
  return true;
};

/** Takes back what a cancelled move wrote. */
export const removeMove = async (context: Move) => {
  const { moves, move, progress, onStatus } = context;
  const { userId } = progress;
  onStatus?.({ step: 'removing' });
  const { root } = progress;
  if (await expectRoot(progress)) {
    const own = new Set(progress.ids);
    const added = (await listNodes(userId, [...own], 'parentId')).filter(
      (node) => !own.has(node.id)
    );
    if (added.length > 0)
      throw new MoveProblemError([
        `${titleOf(root.name)} was not removed, because somebody has added something to it: ${added
          .slice(0, 5)
          .map((node) => titleOf('name' in node ? (node.name ?? '') : ''))
          .join(', ')}. Move that somewhere else, then try again.`,
      ]);
    await run(
      window.colanode.executeMutation({
        type: 'node.delete',
        userId,
        nodeId: root.id,
      })
    );
  }
  await untilSent(context, new Map(), false);
  await moves.clean(move.id);
};

/**
 * Writes the pages of a move, checks them on the server, and only then says
 * that they arrived. It can be cut off anywhere and called again.
 */
export const carryOutMove = async (
  context: Move,
  archive: TransferArchive
): Promise<'received' | 'cancelled'> => {
  const { moves, move, progress, onStatus } = context;
  const plan = planMove(archive.manifest, move.id, progress);
  const files = new Map(
    archive.manifest.files.map((file) => [plan.fileId(file.id), file.name])
  );
  const complete = async () => {
    if (!(await writeItems(context, archive, plan))) return false;
    onStatus?.({ step: 'sending' });
    if (!(await untilSent(context, files))) return false;
    return checkItems(context, archive, plan);
  };
  if (await complete()) {
    const nodes = Object.fromEntries(
      plan.items.map((item) => [item.source.id, item.id])
    );
    const result = await moves.finish(move.id, {
      sha256: move.sha256,
      workspaceId: progress.workspaceId,
      nodes,
    });
    if (result === 'received') return result;
  }
  await removeMove(context);
  return 'cancelled';
};
