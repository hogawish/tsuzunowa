import path from 'node:path';

import { z } from 'zod/v4';

import { resolveConfigReference } from './utils';

const s3StorageProviderConfigSchema = z.object({
  type: z.literal('s3'),
  endpoint: z
    .string({ error: 'Storage S3 endpoint is required' })
    .transform(resolveConfigReference),
  accessKey: z
    .string({ error: 'Storage S3 access key is required' })
    .transform(resolveConfigReference),
  secretKey: z
    .string({ error: 'Storage S3 secret key is required' })
    .transform(resolveConfigReference),
  bucket: z
    .string({ error: 'Storage S3 bucket is required' })
    .transform(resolveConfigReference),
  region: z.string({ error: 'Storage S3 region is required' }),
  forcePathStyle: z.boolean().optional(),
});

const fileStorageProviderConfigSchema = z.object({
  type: z.literal('file'),
  directory: z
    .string({ error: 'Storage file directory is required' })
    .default('./data')
    .transform(resolveConfigReference),
});

const gcsStorageProviderConfigSchema = z.object({
  type: z.literal('gcs'),
  bucket: z
    .string({ error: 'Storage GCS bucket is required' })
    .transform(resolveConfigReference),
  projectId: z
    .string({ error: 'Storage GCS project ID is required' })
    .transform(resolveConfigReference),
  credentials: z
    .string({ error: 'Storage GCS credentials is required' })
    .transform(resolveConfigReference),
});

const azureStorageProviderConfigSchema = z.object({
  type: z.literal('azure'),
  account: z
    .string({ error: 'Storage Azure account is required' })
    .transform(resolveConfigReference),
  accountKey: z
    .string({ error: 'Storage Azure account key is required' })
    .transform(resolveConfigReference),
  containerName: z
    .string({ error: 'Storage Azure container name is required' })
    .transform(resolveConfigReference),
});

const providerConfigSchema = z.discriminatedUnion('type', [
  s3StorageProviderConfigSchema,
  fileStorageProviderConfigSchema,
  gcsStorageProviderConfigSchema,
  azureStorageProviderConfigSchema,
]);

export const storageProviderConfigSchema = providerConfigSchema.prefault({
  type: 'file',
});

/** The name of the storage in `provider` on the rows of uploaded files. */
export const PRIMARY_STORAGE_ID = 'primary';

/**
 * Further storages that uploaded files can be read from. Rows of files refer to
 * the id, so it must stay the same for as long as files are in that storage.
 */
const externalStoragesConfigSchema = z
  .array(
    z.object({
      id: z
        .string()
        .regex(
          /^[a-z0-9][a-z0-9-]{0,39}$/,
          'A storage id has up to 40 lowercase letters, digits and hyphens'
        ),
      provider: providerConfigSchema,
    })
  )
  .default([])
  .refine(
    (storages) =>
      new Set([PRIMARY_STORAGE_ID, ...storages.map(({ id }) => id)]).size ===
      storages.length + 1,
    'Every external storage needs an id of its own, other than "primary"'
  );

/** How finished uploads are moved to an external storage, once that is on. */
const transferConfigSchema = z
  .object({
    /** Files copied at the same time. */
    parallel: z.number().int().min(1).max(16).default(2),
    /** How long the server keeps its own copy of a file that was moved. */
    keepCopyHours: z.number().nonnegative().default(24),
    /**
     * How long an external storage keeps a file that people deleted. Longer
     * than database backups are kept, or a restored one points to nothing.
     */
    keepDeletedDays: z.number().nonnegative().default(30),
    /**
     * Where the server keeps the proof that it is the one that may change the
     * external storages. Without it they are only read. The directory has to
     * outlast the container, and must not be copied to another server along
     * with the database or the files.
     */
    identityDirectory: z
      .string()
      .min(1)
      .transform(resolveConfigReference)
      .optional(),
  })
  .prefault({});

export const tusLockerSchema = z
  .discriminatedUnion('type', [
    z.object({
      type: z.literal('redis'),
      prefix: z
        .string()
        .default('colanode:tus:lock')
        .transform(resolveConfigReference),
    }),
    z.object({
      type: z.literal('memory'),
    }),
  ])
  .prefault({
    type: 'memory',
  });

export const tusCacheSchema = z
  .discriminatedUnion('type', [
    z.object({ type: z.literal('none') }),
    z.object({
      type: z.literal('redis'),
      prefix: z
        .string()
        .default('colanode:tus:kv')
        .transform(resolveConfigReference),
    }),
  ])
  .prefault({
    type: 'none',
  });

export const tusConfigSchema = z
  .object({
    locker: tusLockerSchema,
    cache: tusCacheSchema,
  })
  .prefault({});

export const storageConfigSchema = z
  .object({
    tus: tusConfigSchema,
    provider: storageProviderConfigSchema,
    external: externalStoragesConfigSchema,
    transfer: transferConfigSchema,
  })
  .refine(({ provider, external, transfer: { identityDirectory } }) => {
    if (!identityDirectory) return true;
    const holdsProof = (directory: string) => {
      const inside = path.relative(directory, identityDirectory);
      return !path.isAbsolute(inside) && inside.split(path.sep)[0] !== '..';
    };
    return ![{ provider }, ...external].some(
      ({ provider }) =>
        provider.type === 'file' && holdsProof(provider.directory)
    );
  }, 'storage.transfer.identityDirectory must be outside the directories that hold files')
  .prefault({});

export type TusLockerConfig = z.infer<typeof tusLockerSchema>;
export type TusCacheConfig = z.infer<typeof tusCacheSchema>;
export type TusConfig = z.infer<typeof tusConfigSchema>;

export type StorageProviderConfig = z.infer<typeof storageProviderConfigSchema>;
export type S3StorageProviderConfig = z.infer<
  typeof s3StorageProviderConfigSchema
>;
export type FileStorageProviderConfig = z.infer<
  typeof fileStorageProviderConfigSchema
>;
export type GCSStorageProviderConfig = z.infer<
  typeof gcsStorageProviderConfigSchema
>;
export type AzureStorageProviderConfig = z.infer<
  typeof azureStorageProviderConfigSchema
>;
export type StorageConfig = z.infer<typeof storageConfigSchema>;
