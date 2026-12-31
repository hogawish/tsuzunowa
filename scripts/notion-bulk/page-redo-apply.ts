import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';

import { richTextContentSchema, type Mutation } from '@colanode/core';
import { YDoc } from '@colanode/crdt';

import type { ArchiveFile } from './archive';
import type { PlannedFile, PlannedNode } from './checkpoint';
import { bodyMutation, MUTATION_LIMIT, planDocument } from './document-updates';
import { nameOf } from './page-check';
import {
  nodeUpdate,
  readState,
  written,
  type LiveBody,
  type RedoMemory,
  type RedoPlan,
  type RedoReader,
} from './page-redo';
import { creation } from './transfer';

export type RedoWriter = RedoReader & {
  mutate(mutations: Mutation[]): Promise<{ id: string; status: number }[]>;
  upload(
    row: PlannedFile,
    file: ArchiveFile,
    onLocation: (location: string) => void,
    deferVerification: boolean
  ): Promise<{ hash: string }>;
  repairFollowup(
    candidate: {
      kind: 'parent';
      nodeId: string;
      parentId: string;
      originalParentId: string;
    },
    approval?: string
  ): Promise<{
    status: string;
    approval?: string;
    details: Record<string, unknown>;
  }>;
};

export type RedoResult = {
  /** Left alone because somebody was working there at that moment. */
  busy: string[];
  /** Could not be moved, with the reason the server gave. */
  notMoved: { title: string; reason: string }[];
};

/** What is about to be replaced, to look things up in later. */
export async function contentsBefore(client: RedoReader, plan: RedoPlan) {
  const ids = new Set(
    [
      ...plan.bodies.filter(({ created }) => !created),
      ...plan.values,
      ...plan.moves,
    ].map(({ id }) => id)
  );
  const saved: Record<string, { attributes: unknown; body: unknown }> = {};
  for (const id of ids) {
    const node = await client.node(id);
    const isBody = plan.bodies.some((body) => body.id === id);
    saved[id] = {
      attributes: node && new YDoc(node.state).getObject(),
      body: isBody ? (await client.body(id)).content : undefined,
    };
  }
  return saved;
}

/**
 * Writes a plan a person approved. Every step can be repeated: what is added
 * has its ID in the memory before it is sent, and what was written is noted
 * after, so a run that stopped carries on.
 */
export async function applyRedo(
  client: RedoWriter,
  plan: RedoPlan,
  memory: RedoMemory,
  keepMemory: () => Promise<void>,
  open: (
    write: (archive: ReadonlyMap<string, ArchiveFile>) => Promise<void>
  ) => Promise<void>
): Promise<RedoResult> {
  if (!plan.uploads.length)
    return write(client, plan, memory, keepMemory, new Map());
  let result: RedoResult | undefined;
  // Opened first: without the export nothing is written at all.
  await open(async (archive) => {
    for (const { path, size } of plan.uploads)
      assert(
        archive.get(path)?.size === size,
        'The export no longer has this attachment: ' + path
      );
    result = await write(client, plan, memory, keepMemory, archive);
  });
  return result!;
}

async function write(
  client: RedoWriter,
  plan: RedoPlan,
  memory: RedoMemory,
  keepMemory: () => Promise<void>,
  archive: ReadonlyMap<string, ArchiveFile>
): Promise<RedoResult> {
  const result: RedoResult = { busy: [], notMoved: [] };
  const send = async (mutations: Mutation[], title: string) => {
    for (const { status } of await client.mutate(mutations))
      if (status !== 200 && status !== 201)
        throw new Error(
          'Tsuzunowa refused to save "' + title + '" (status ' + status + ').'
        );
  };
  const note = (id: string) => (memory.written[id] ??= {});

  const earlier = new Set(Object.values(memory.ids));
  const created = (memory.created ??= {});
  /** Already removed again by a person. The server does not add them twice. */
  const removed = new Set<string>();
  for (const { id, keys } of plan.creates)
    for (const key of keys) memory.ids[key] = id;
  if (plan.creates.length) await keepMemory();
  try {
    for (const create of plan.creates) {
      if (removed.has(create.parentId)) {
        removed.add(create.id);
        continue;
      }
      // One at a time: a node is refused until its parent is there.
      await send(
        [
          creation(
            {
              id: create.id,
              attrs: JSON.stringify(create.attributes),
            } as PlannedNode,
            create.parentId
          ),
        ],
        create.title
      );
      created[create.id] = true;
      if (earlier.has(create.id) && !(await client.node(create.id)))
        removed.add(create.id);
    }
  } finally {
    if (plan.creates.length) await keepMemory();
  }

  for (const move of plan.moves) {
    const candidate = {
      kind: 'parent' as const,
      nodeId: move.id,
      parentId: move.to,
      originalParentId: move.from,
    };
    const preview = await client.repairFollowup(candidate);
    if (preview.status === 'ready' && preview.approval)
      await client.repairFollowup(candidate, preview.approval);
    else if (preview.status !== 'already-applied') {
      result.notMoved.push({
        title: move.title,
        reason: String(preview.details.reason ?? preview.status),
      });
      continue;
    }
    note(move.id).parentId = move.to;
    await keepMemory();
  }

  for (const { id, path, size } of plan.uploads) {
    if (removed.has(id)) continue;
    await client.upload(
      {
        id,
        owner: '',
        path,
        size,
        location: null,
        hash: null,
        // It may have been under way when an earlier run stopped.
        upload_started: 1,
      },
      archive.get(path)!,
      () => {},
      false
    );
  }

  for (const body of plan.bodies) {
    if (removed.has(body.id)) continue;
    if (body.created) {
      const { updates, blocked } = planDocument(body.id, body.blocks);
      assert(!blocked, 'The page is too large to save: ' + body.title);
      for (const update of updates) await send([update], body.title);
    } else {
      // Attachments may have taken a while. Nobody's work since is replaced.
      const now: LiveBody = await client.body(body.id);
      if (now.revision !== body.revision) {
        result.busy.push(body.title);
        continue;
      }
      const doc = new YDoc(now.state, body.id);
      const update = doc.update(richTextContentSchema, {
        type: 'rich_text',
        blocks: body.blocks,
      });
      if (update) {
        const mutation = bodyMutation(body.id, update);
        assert(
          Buffer.byteLength(JSON.stringify({ mutations: [mutation] })) <=
            MUTATION_LIMIT,
          'The page is too large to replace at once: ' + body.title
        );
        await send([mutation], body.title);
      }
    }
    note(body.id).body = body.digest;
    await keepMemory();
  }

  for (const change of plan.values) {
    const node = await client.node(change.id);
    assert(node, 'The page is gone: ' + change.title);
    const now = readState(node.state);
    if (
      nameOf(now) !== change.title ||
      Object.entries(change.before).some(
        ([id, value]) =>
          now.type !== 'record' ||
          !isDeepStrictEqual(written(now.fields[id]) ?? null, value)
      )
    ) {
      result.busy.push(change.title);
      continue;
    }
    const mutation = nodeUpdate(change.id, node.state, (attrs) => ({
      ...attrs,
      ...(change.name !== undefined && { name: change.name }),
      ...(attrs.type === 'record' && {
        fields: { ...attrs.fields, ...change.fields },
      }),
    }));
    if (mutation) await send([mutation], change.title);
    const saved = note(change.id);
    if (change.name !== undefined) saved.name = change.name;
    if (Object.keys(change.fields).length)
      saved.fields = {
        ...saved.fields,
        ...Object.fromEntries(
          Object.entries(change.fields).map(([id, { value }]) => [id, value])
        ),
      };
    await keepMemory();
  }
  return result;
}
