import fs from 'fs';

import { z } from 'zod/v4';

import {
  serverDesktopAppSchema,
  serverIntegrationsConfigSchema,
} from '@colanode/core';

import { accountConfigSchema } from './account';
import { administrationConfigSchema } from './administration';
import { aiConfigSchema } from './ai';
import { chatConfigSchema } from './chat';
import { corsSchema } from './cors';
import { emailConfigSchema } from './email';
import { jobsConfigSchema } from './jobs';
import { loggingConfigSchema } from './logging';
import { postgresConfigSchema } from './postgres';
import { rateLimitsConfigSchema } from './rate-limits';
import { redisConfigSchema } from './redis';
import { storageConfigSchema } from './storage';
import { trashConfigSchema } from './trash';
import { trustedProxiesConfigSchema } from './trusted-proxies';
import { usageConfigSchema } from './usage';
import {
  resolveConfigReference,
  resolveOptionalConfigReference,
} from './utils';
import { workspaceConfigSchema } from './workspace';

const serverModeSchema = z.enum(['standalone', 'cluster']);

const configSchema = z.object({
  name: z
    .string()
    .default('Tsuzunowa Server')
    .transform(resolveConfigReference),
  avatar: z.string().optional().transform(resolveOptionalConfigReference),
  web: z
    .object({
      domain: z.string().transform(resolveConfigReference),
      protocol: z.string().default('https').transform(resolveConfigReference),
    })
    .optional(),
  mode: serverModeSchema
    .default('standalone')
    .transform(resolveConfigReference),
  pathPrefix: z.string().optional().transform(resolveOptionalConfigReference),
  scopedDocumentSync: z.boolean().default(true),
  partialPageSync: z.boolean().default(false),
  cors: corsSchema,
  trustedProxies: trustedProxiesConfigSchema,
  account: accountConfigSchema,
  administration: administrationConfigSchema,
  chat: chatConfigSchema,
  integrations: serverIntegrationsConfigSchema.optional(),
  desktopApp: serverDesktopAppSchema.optional(),
  postgres: postgresConfigSchema,
  redis: redisConfigSchema,
  rateLimits: rateLimitsConfigSchema,
  storage: storageConfigSchema,
  email: emailConfigSchema,
  ai: aiConfigSchema,
  jobs: jobsConfigSchema,
  trash: trashConfigSchema,
  logging: loggingConfigSchema,
  usage: usageConfigSchema,
  workspace: workspaceConfigSchema,
  notionMigration: z
    .object({
      encryptionKey: z
        .string()
        .optional()
        .transform(resolveOptionalConfigReference),
    })
    .prefault({}),
});

export type Configuration = z.infer<typeof configSchema>;

const loadConfigFromPath = (configPath: string): Partial<Configuration> => {
  if (!fs.existsSync(configPath)) {
    throw new Error(`Configuration file not found: ${configPath}`);
  }

  const raw = fs.readFileSync(configPath, 'utf-8');
  const parsed = JSON.parse(raw);
  return parsed;
};

const buildConfig = (): Configuration => {
  try {
    const configPath = process.env.CONFIG;
    const input = configPath ? loadConfigFromPath(configPath) : {};
    return configSchema.parse(input);
  } catch (error) {
    if (error instanceof z.ZodError) {
      console.error('Configuration validation error:');
      error.issues.forEach((issue) => {
        console.error(`- ${issue.path.join('.')}: ${issue.message}`);
      });
    } else {
      console.error('Configuration validation error:', error);
    }

    process.exit(1);
  }
};

export const config = buildConfig();
