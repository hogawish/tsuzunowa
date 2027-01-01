import { z } from 'zod/v4';

import {
  resolveConfigReference,
  resolveOptionalConfigReference,
} from './utils';

export const accountVerificationTypeSchema = z.enum([
  'automatic',
  'manual',
  'email',
]);

export type AccountVerificationType = z.infer<
  typeof accountVerificationTypeSchema
>;

export const googleConfigSchema = z
  .discriminatedUnion('enabled', [
    z.object({
      enabled: z.literal(true),
      clientId: z
        .string({
          error: 'Google client ID is required when Google login is enabled.',
        })
        .transform(resolveConfigReference),
      clientSecret: z
        .string({
          error:
            'Google client secret is required when Google login is enabled.',
        })
        .transform(resolveConfigReference),
    }),
    z.object({
      enabled: z.literal(false),
    }),
  ])
  .prefault({
    enabled: false,
  });

/**
 * What a sign-in provider needs from the server itself. Which provider it is,
 * a server operator sets on the screen.
 */
export const signInProviderConfigSchema = z
  .object({
    /**
     * Where browsers reach this server, without a slash at the end. Without it,
     * the address of the web app is used.
     */
    serverAddress: z
      .string()
      .optional()
      .transform(resolveOptionalConfigReference),
    /** 32 bytes in base64. Encrypts the client secret in the database. */
    encryptionKey: z
      .string()
      .optional()
      .transform(resolveOptionalConfigReference),
    /**
     * Where the server keeps a key it made itself, when encryptionKey is not
     * set. It has to outlast the container and stays out of database backups.
     */
    keyDirectory: z
      .string()
      .optional()
      .transform(resolveOptionalConfigReference),
  })
  .prefault({});

export const accountConfigSchema = z
  .object({
    verificationType: accountVerificationTypeSchema
      .transform(resolveConfigReference)
      .default('automatic'),
    otpTimeout: z.coerce.number().default(600),
    google: googleConfigSchema,
    signInProvider: signInProviderConfigSchema,
  })
  .prefault({});

export type AccountConfig = z.infer<typeof accountConfigSchema>;
