import { afterAll, beforeAll, expect, it } from 'vitest';

import { ApiErrorCode, generateId, IdType } from '@colanode/core';
import { storage } from '@colanode/server/lib/storage';

import { buildTestApp } from '../helpers/app';
import { buildAuthHeader, createAccount, createDevice } from '../helpers/seed';

const app = buildTestApp();
let headers: Record<string, string>;

beforeAll(async () => {
  await app.ready();
  const account = await createAccount();
  const { token } = await createDevice({ accountId: account.id });
  headers = buildAuthHeader(token);
});

afterAll(async () => {
  await app.close();
});

const get = (id: string) =>
  app.inject({
    method: 'GET',
    url: `/client/v1/avatars/${encodeURIComponent(id)}`,
    headers,
  });

it('returns an uploaded avatar', async () => {
  const id = generateId(IdType.Avatar);
  const image = Buffer.from('image');
  await storage.upload(`avatars/${id}.jpeg`, image, 'image/jpeg');

  const response = await get(id);
  expect(response.statusCode).toBe(200);
  expect(response.headers['content-type']).toBe('image/jpeg');
  expect(response.headers['x-content-type-options']).toBe('nosniff');
  expect(response.headers['content-disposition']).toBeUndefined();
  expect(response.rawPayload).toEqual(image);
});

it('answers only to the id of an avatar', async () => {
  const fileId = generateId(IdType.File);
  await storage.upload(
    `avatars/${fileId}.jpeg`,
    Buffer.from('image'),
    'image/jpeg'
  );

  for (const id of [fileId, `folder/${generateId(IdType.Avatar)}`, 'a.b']) {
    const response = await get(id);
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({
      code: ApiErrorCode.AvatarDownloadFailed,
    });
  }
});
