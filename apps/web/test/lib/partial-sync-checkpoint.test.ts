import { Buffer } from 'node:buffer';

import { expect, it } from 'vitest';
import * as Y from 'yjs';

import { mergeUpdates, YDoc } from '@colanode/crdt';

const hasText = (bytes: Uint8Array, text: string) =>
  Buffer.from(bytes).includes(Buffer.from(text));

it('re-encodes a live checkpoint without old payloads and keeps both peers editable', () => {
  const author = new Y.Doc({ gc: false });
  const object = author.getMap('object');
  const body = new Y.Text();
  const options = new Y.Map();
  object.set('body', body);
  object.set('options', options);
  object.set('name', 'OLD_TITLE_MARKER');
  body.insert(0, 'OLD_BODY_MARKER');
  options.set('removed', { name: 'OLD_OPTION_MARKER' });
  const firstUpdate = Y.encodeStateAsUpdate(author);
  const initialVector = Y.encodeStateVector(author);

  object.set('name', 'Current title');
  body.delete(0, body.length);
  body.insert(0, 'Current body');
  options.delete('removed');
  options.set('current', { name: 'Current option' });
  const beforeShare = Y.encodeStateAsUpdate(author, initialVector);
  const merged = mergeUpdates([firstUpdate, beforeShare]);
  const checkpoint = YDoc.createSyncCheckpoint([firstUpdate, beforeShare]);
  if (!checkpoint) throw new Error('Checkpoint should be complete');

  for (const value of [
    'OLD_TITLE_MARKER',
    'OLD_BODY_MARKER',
    'OLD_OPTION_MARKER',
  ]) {
    expect(hasText(merged, value)).toBe(true);
    expect(hasText(checkpoint, value)).toBe(false);
  }

  const invited = new Y.Doc();
  Y.applyUpdate(invited, checkpoint);
  expect(invited.getMap('object').toJSON()).toEqual(object.toJSON());
  expect(Y.encodeStateVector(invited)).toEqual(Y.encodeStateVector(author));

  const shareVector = Y.encodeStateVector(author);
  body.insert(body.length, ' author');
  const invitedBody = invited.getMap('object').get('body') as Y.Text;
  invitedBody.insert(invitedBody.length, ' invited');
  const fromAuthor = Y.encodeStateAsUpdate(author, shareVector);
  const fromInvited = Y.encodeStateAsUpdate(invited, shareVector);
  Y.applyUpdate(author, fromInvited);
  Y.applyUpdate(invited, fromAuthor);
  expect(invitedBody.toString()).toBe(body.toString());
  expect(body.toString()).toContain('author');
  expect(body.toString()).toContain('invited');
});

it('strips deleted text from an opaque post-share update', () => {
  const author = new Y.Doc({ gc: false });
  const body = new Y.Text();
  author.getMap('object').set('body', body);
  body.insert(0, 'Current');
  const baseline = Y.encodeStateAsUpdate(author);
  const shareVector = Y.encodeStateVector(author);
  body.insert(body.length, 'OFFLINE_REMOVED_MARKER');
  body.delete('Current'.length, 'OFFLINE_REMOVED_MARKER'.length);
  const wireUpdate = Y.encodeStateAsUpdate(author, shareVector);
  expect(hasText(wireUpdate, 'OFFLINE_REMOVED_MARKER')).toBe(true);

  const checkpoint = YDoc.createSyncCheckpoint([baseline, wireUpdate]);
  if (!checkpoint) throw new Error('Checkpoint should be complete');
  expect(hasText(checkpoint, 'OFFLINE_REMOVED_MARKER')).toBe(false);
  const compact = new Y.Doc();
  Y.applyUpdate(compact, checkpoint);
  expect(compact.getMap('object').get('body')?.toString()).toBe('Current');
  expect(Y.encodeStateVector(compact)).toEqual(Y.encodeStateVector(author));
});

it('refuses checkpoints with missing struct or deletion dependencies', () => {
  const author = new Y.Doc({ gc: false });
  const body = new Y.Text();
  author.getMap('object').set('body', body);
  body.insert(0, 'BASE_MARKER');
  const baseline = Y.encodeStateAsUpdate(author);
  const vector = Y.encodeStateVector(author);
  body.delete(0, body.length);
  const deletion = Y.encodeStateAsUpdate(author, vector);
  body.insert(0, 'PENDING_MARKER');
  const insertion = Y.encodeStateAsUpdate(author, vector);

  expect(YDoc.createSyncCheckpoint([deletion])).toBeNull();
  expect(YDoc.createSyncCheckpoint([insertion])).toBeNull();
  const checkpoint = YDoc.createSyncCheckpoint([insertion, baseline]);
  if (!checkpoint) throw new Error('Dependencies should have been resolved');
  expect(hasText(checkpoint, 'BASE_MARKER')).toBe(false);
  expect(hasText(checkpoint, 'PENDING_MARKER')).toBe(true);
});

it('refuses an extra Yjs root even when the application object matches', () => {
  const author = new Y.Doc();
  author.getMap('object').set('name', 'Shared');
  author.getText('other').insert(0, 'HIDDEN_ROOT_MARKER');
  expect(YDoc.createSyncCheckpoint([Y.encodeStateAsUpdate(author)])).toBeNull();
});

it('withholds a body if a retained removed block still carries attributes', () => {
  const author = new Y.Doc();
  const root = author.getMap('object');
  const blocks = new Y.Map();
  const image = new Y.Map();
  root.set('type', 'rich_text');
  root.set('blocks', blocks);
  blocks.set('image', image);
  image.set('type', 'image');
  image.set('removed', true);
  image.set('attrs', { name: 'REMOVED_IMAGE_MARKER' });
  const raw = Y.encodeStateAsUpdate(author);
  expect(new YDoc(raw, 'body').getObject()).toEqual({
    type: 'rich_text',
    blocks: {},
  });
  expect(hasText(raw, 'REMOVED_IMAGE_MARKER')).toBe(true);
  expect(YDoc.createSyncCheckpoint([raw], undefined, 'body')).toBeNull();
});

it('withholds a checkpoint when GC retains an unrecognized deleted map key', () => {
  const author = new Y.Doc();
  const object = author.getMap('object');
  object.set('name', 'Shared');
  object.set('REMOVED_MAP_KEY', 'discarded value');
  object.delete('REMOVED_MAP_KEY');
  const raw = Y.encodeStateAsUpdate(author);
  expect(hasText(raw, 'REMOVED_MAP_KEY')).toBe(true);
  expect(YDoc.createSyncCheckpoint([raw], () => true)).toBeNull();
});
