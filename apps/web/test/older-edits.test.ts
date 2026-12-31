import { expect, it } from 'vitest';
import * as Y from 'yjs';

import { renewOlderEdits } from '@colanode/client/lib/older-edits';
import type { DocumentService } from '@colanode/client/services/workspaces/document-service';
import {
  BODY_FORM,
  generateId,
  IdType,
  type RichTextContent,
  richTextContentSchema as schema,
  type UpdateDocumentMutationData,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';

import { setupDevice } from './helpers/body-device';

const page = generateId(IdType.Page);
const body = (texts: Record<string, string>): RichTextContent => ({
  type: 'rich_text',
  blocks: Object.fromEntries(
    Object.entries(texts).map(([id, text], index) => [
      id,
      {
        id,
        type: 'paragraph',
        parentId: page,
        index: `a${index}`,
        content: [{ type: 'text', text }],
      },
    ])
  ),
});
const map = (values: object) => new Y.Map(Object.entries(values));
const list = (text: string) => Y.Array.from([map({ type: 'text', text })]);

/** A window of the version before, which keeps each text in a list. */
const olderWindow = () => {
  const doc = new Y.Doc();
  const change = (write: (blocks: Y.Map<Y.Map<unknown>>) => void) => {
    const known = Y.encodeStateVector(doc);
    doc.transact(() =>
      write(doc.getMap('object').get('blocks') as Y.Map<Y.Map<unknown>>)
    );
    return Y.encodeStateAsUpdate(doc, known);
  };
  doc.getMap('object').set('type', 'rich_text');
  doc.getMap('object').set('blocks', new Y.Map());
  change((blocks) => {
    for (const block of Object.values(body({ a: 'hello', b: 'second' }).blocks))
      blocks.set(
        block.id,
        map({ ...block, content: list(block.content![0]!.text!) })
      );
  });
  return {
    base: Y.encodeStateAsUpdate(doc),
    type: (id: string, text: string) =>
      change((blocks) => blocks.get(id)!.set('content', list(text))),
  };
};

type Device = Awaited<ReturnType<typeof setupDevice>>;
let revision = 0;
const receive = (
  device: Device,
  data: Uint8Array,
  id = generateId(IdType.Update)
) =>
  (device.workspace.documents as DocumentService).syncServerDocumentUpdate({
    id,
    documentId: page,
    rootId: 'space',
    workspaceId: 'workspace',
    revision: String(++revision),
    data: encodeState(data),
    createdAt: new Date().toISOString(),
    createdBy: 'member',
    mergedUpdates: null,
  });
const queued = async (device: Device) =>
  (
    await device.database
      .selectFrom('mutations')
      .select('data')
      .where('type', '=', 'document.update')
      .orderBy('id')
      .execute()
  ).map(({ data }) => JSON.parse(data) as UpdateDocumentMutationData);
const shown = async (device: Device) => {
  const { content } = await device.database
    .selectFrom('documents')
    .select('content')
    .where('id', '=', page)
    .executeTakeFirstOrThrow();
  return Object.values((JSON.parse(content) as RichTextContent).blocks).map(
    (block) => block.content?.map(({ text }) => text).join('') ?? ''
  );
};

it('keeps what was typed before the app was updated, beside what others wrote', async () => {
  const window = olderWindow();
  const device = await setupDevice(page);
  await receive(device, window.base);
  expect((await device.save(window.type('a', 'one hello'))).success).toBe(true);
  expect((await device.save(window.type('a', 'one two hello'))).success).toBe(
    true
  );
  const before = await queued(device);

  // Meanwhile, in the new form.
  const other = new YDoc(window.base);
  const theirs = other.update(schema, body({ a: 'hello!!', b: 'second' }))!;

  await renewOlderEdits(device.workspace);
  const after = await queued(device);
  expect(after.map(({ updateId }) => updateId)).toEqual(
    before.map(({ updateId }) => updateId)
  );
  expect(after.map(({ form }) => form)).toEqual([BODY_FORM, BODY_FORM]);
  expect(await shown(device)).toEqual(['one two hello', 'second']);
  // Once is enough.
  await renewOlderEdits(device.workspace);
  expect(await queued(device)).toEqual(after);

  await receive(device, theirs);
  expect(await shown(device)).toEqual(['one two hello!!', 'second']);

  // The server takes them, and hands them back.
  const server = new YDoc(window.base);
  server.applyUpdate(theirs);
  for (const { data, form, updateId } of after) {
    const update = Uint8Array.from(Buffer.from(data, 'base64'));
    expect(server.applyEdit(update, form)).toBe('applied');
    await receive(device, update, updateId);
  }
  expect(await shown(device)).toEqual(['one two hello!!', 'second']);
  expect(server.getObject()).toEqual(
    body({ a: 'one two hello!!', b: 'second' })
  );
  await device.database.destroy();
});

it('does not store what an older window writes over a text', async () => {
  const window = olderWindow();
  const device = await setupDevice(page);
  await receive(device, window.base);
  const other = new YDoc(window.base);
  await receive(
    device,
    other.update(schema, body({ a: 'hello!!', b: 'second' }))!
  );

  const over = await device.save(window.type('a', 'hello old'));
  expect(over.success).toBe(false);
  expect((await device.save(window.type('b', 'second old'))).success).toBe(
    false
  );
  expect(await shown(device)).toEqual(['hello!!', 'second']);
  expect(await queued(device)).toEqual([]);
  await device.database.destroy();
});
