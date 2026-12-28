import sharp from 'sharp';

import { generateId, IdType } from '@colanode/core';
import { storage } from '@colanode/server/lib/storage';

// Every image is under this name, whichever of the two types it has, so that
// one read finds it and a server from before PNG still does.
const avatarPath = (id: string) => `avatars/${id}.jpeg`;

/**
 * Stores an uploaded image at the size of an icon. One with transparent parts
 * becomes a PNG, which keeps them, and any other a JPEG, which is smaller.
 */
export const saveAvatar = async (image: Buffer): Promise<string> => {
  const icon = sharp(image).resize({ width: 500, height: 500, fit: 'inside' });
  const { hasAlpha } = await sharp(image).metadata();
  const transparent = hasAlpha && !(await sharp(image).stats()).isOpaque;

  const id = generateId(IdType.Avatar);
  await storage.upload(
    avatarPath(id),
    await (transparent ? icon.png() : icon.jpeg()).toBuffer(),
    transparent ? 'image/png' : 'image/jpeg'
  );
  return id;
};

/** Reads a stored image whole, which is small, and tells its type by its bytes. */
export const readAvatar = async (id: string) => {
  const { stream } = await storage.download(avatarPath(id));
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  const data = Buffer.concat(chunks);
  const isPng = data.subarray(0, 4).equals(Buffer.from('\x89PNG', 'latin1'));
  return { data, type: isPng ? 'image/png' : 'image/jpeg' };
};
