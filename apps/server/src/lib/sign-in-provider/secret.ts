import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { config } from '@colanode/server/lib/config';

const KEY_FILE = 'sign-in-provider.key';
const KEY_BYTES = 32;

/** 32 random bytes as text. Tickets, links and browser marks all look alike. */
export const createSecret = () => randomBytes(32).toString('base64url');

/** What is stored in place of a secret. */
export const hashSecret = (secret: string) =>
  createHash('sha256').update(secret).digest('base64url');

export const matchesHash = (secret: string, hash: string) => {
  const given = Buffer.from(hashSecret(secret));
  const expected = Buffer.from(hash);
  return given.length === expected.length && timingSafeEqual(given, expected);
};

const keyDirectory = () =>
  config.account.signInProvider.keyDirectory ||
  process.env.TSUZUNOWA_SIGN_IN_KEY_DIRECTORY ||
  config.storage.transfer.identityDirectory;

const parseKey = (text: string) => {
  const key = Buffer.from(text.trim(), 'base64');
  if (key.length !== KEY_BYTES)
    throw new Error('The sign-in provider key has to be 32 bytes in base64.');
  return key;
};

/** Servers of a cluster would each make a key of their own. */
export const canStoreClientSecret = () =>
  !!config.account.signInProvider.encryptionKey ||
  (config.mode === 'standalone' && !!keyDirectory());

const readKey = async (create: boolean): Promise<Buffer> => {
  const { encryptionKey } = config.account.signInProvider;
  if (encryptionKey) return parseKey(encryptionKey);
  const directory = keyDirectory();
  if (!directory || config.mode !== 'standalone')
    throw new Error('This server has no key for the client secret.');
  const file = path.join(directory, KEY_FILE);
  if (create) {
    await fs.mkdir(directory, { recursive: true });
    await fs
      .writeFile(file, randomBytes(KEY_BYTES).toString('base64'), {
        flag: 'wx',
        mode: 0o600,
      })
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
  }
  return parseKey(await fs.readFile(file, 'utf8'));
};

export type SecretOwner = { issuer: string; clientId: string };

// A secret opens only for the provider it was entered for, so that nobody can
// have it sent elsewhere by changing the address next to it.
const boundTo = ({ issuer, clientId }: SecretOwner) =>
  Buffer.from(JSON.stringify(['sign-in-provider', issuer, clientId]));

export const encryptClientSecret = async (
  secret: string,
  owner: SecretOwner
): Promise<string> => {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', await readKey(true), iv);
  cipher.setAAD(boundTo(owner));
  const data = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), data]
    .map((part) => part.toString('base64'))
    .join('.');
};

export const decryptClientSecret = async (
  stored: string,
  owner: SecretOwner
): Promise<string> => {
  const [iv, tag, data] = stored
    .split('.')
    .map((part) => Buffer.from(part, 'base64'));
  if (!iv || !tag || !data || tag.length !== 16)
    throw new Error('The stored client secret is damaged.');
  const decipher = createDecipheriv('aes-256-gcm', await readKey(false), iv);
  decipher.setAAD(boundTo(owner));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString(
    'utf8'
  );
};
