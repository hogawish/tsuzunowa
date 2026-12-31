import { expect, it } from 'vitest';

import {
  BODY_FORM,
  generateId,
  IdType,
  richTextContentSchema,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';

import { setupDevice } from './helpers/body-device';

const write = (page: string, id: string, text: string) =>
  new YDoc().update(richTextContentSchema, {
    type: 'rich_text',
    blocks: {
      [id]: {
        id,
        type: 'paragraph',
        parentId: page,
        index: 'a0',
        content: [{ type: 'text', text }],
      },
    },
  })!;

it('keeps what two devices write in a page that was never saved', async () => {
  // Which one Yjs prefers depends on the random ids of the devices.
  for (let round = 0; round < 6; round++) {
    const page = generateId(IdType.Page);
    const one = await setupDevice(page);
    const two = await setupDevice(page);
    expect((await one.save(write(page, 'a', 'one'), BODY_FORM)).success).toBe(
      true
    );
    expect((await two.save(write(page, 'b', 'two'), BODY_FORM)).success).toBe(
      true
    );

    // The server hands both the same updates, in the order it took them in.
    const sent = [...(await one.unsent()), ...(await two.unsent())];
    expect(sent).toHaveLength(2);
    for (const device of [one, two]) {
      for (const [index, { id, data }] of sent.entries())
        await device.workspace.documents.syncServerDocumentUpdate({
          id,
          documentId: page,
          rootId: 'space',
          workspaceId: 'workspace',
          revision: String(index + 1),
          data: encodeState(data),
          createdAt: new Date().toISOString(),
          createdBy: 'member',
          mergedUpdates: null,
        });
      expect(await device.texts()).toEqual(['one', 'two']);
      expect(await device.unsent()).toEqual([]);
    }
    await one.database.destroy();
    await two.database.destroy();
  }
});
