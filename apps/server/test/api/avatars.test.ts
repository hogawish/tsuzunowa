import sharp from 'sharp';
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

const upload = async (image: Buffer, type: string) => {
  const response = await app.inject({
    method: 'POST',
    url: '/client/v1/avatars',
    headers: { ...headers, 'content-type': type },
    payload: image,
  });
  expect(response.statusCode).toBe(200);
  return get(response.json().id);
};

// A yellow dot on nothing, or on the given color.
const draw = (background: string) =>
  sharp(
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="320"><rect width="640" height="320" fill="${background}"/><circle cx="320" cy="160" r="100" fill="#ffd84d"/></svg>`
    )
  );

const pixel = async (image: Buffer, left: number, top: number) => [
  ...(await sharp(image)
    .ensureAlpha()
    .extract({ left, top, width: 1, height: 1 })
    .raw()
    .toBuffer()),
];

it('keeps the transparent parts of an uploaded image', async () => {
  for (const [image, type] of [
    [await draw('none').png().toBuffer(), 'image/png'],
    [await draw('none').webp().toBuffer(), 'image/webp'],
    [await draw('none').png({ palette: true }).toBuffer(), 'image/png'],
  ] as const) {
    const response = await upload(image, type);
    expect(response.headers['content-type']).toBe('image/png');
    expect(await sharp(response.rawPayload).metadata()).toMatchObject({
      format: 'png',
      width: 500,
      height: 250,
    });
    expect((await pixel(response.rawPayload, 2, 2))[3]).toBe(0);
    expect((await pixel(response.rawPayload, 250, 125))[3]).toBe(255);
  }
});

it('stores an image without transparent parts as it did before', async () => {
  const image = draw('#336699');
  for (const [bytes, type] of [
    [await image.clone().jpeg().toBuffer(), 'image/jpeg'],
    // Has an alpha channel that hides nothing.
    [await image.clone().ensureAlpha().png().toBuffer(), 'image/png'],
  ] as const) {
    const response = await upload(bytes, type);
    expect(response.headers['content-type']).toBe('image/jpeg');
    expect(response.rawPayload).toEqual(
      await sharp(bytes)
        .resize({ width: 500, height: 500, fit: 'inside' })
        .jpeg()
        .toBuffer()
    );
  }
});

it('refuses a file that is no image', async () => {
  const response = await app.inject({
    method: 'POST',
    url: '/client/v1/avatars',
    headers: { ...headers, 'content-type': 'image/png' },
    payload: Buffer.from('no image'),
  });
  expect(response.statusCode).toBe(500);
  expect(response.json()).toMatchObject({
    code: ApiErrorCode.AvatarUploadFailed,
  });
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
