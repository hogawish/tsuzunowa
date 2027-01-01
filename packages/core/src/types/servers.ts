import { z } from 'zod/v4';

import { serverSignInProviderSchema } from '@colanode/core/types/sign-in-provider';

// These URLs are public connection information, never credential containers.
export const bridgeBaseUrlSchema = z
  .string()
  .trim()
  .url()
  .refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return (
      ['http:', 'https:'].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  }, 'Use an HTTP(S) Bridge base URL without credentials, query parameters or a fragment.');

export const serverIntegrationsConfigSchema = z.object({
  bridge: z.object({ baseUrl: bridgeBaseUrlSchema }).optional(),
});

export type ServerIntegrationsConfig = z.infer<
  typeof serverIntegrationsConfigSchema
>;

export const serverGoogleConfigSchema = z.discriminatedUnion('enabled', [
  z.object({
    enabled: z.literal(true),
    clientId: z.string(),
  }),
  z.object({
    enabled: z.literal(false),
  }),
]);

export const serverAccountConfigSchema = z.object({
  google: serverGoogleConfigSchema,
  /** Left out on a server without a sign-in provider. */
  provider: serverSignInProviderSchema.optional(),
});

export const serverAppearanceSchema = z.object({
  theme: z.enum(['classic', 'tsuzunowa']),
  version: z.number().int().nonnegative(),
});
export type ServerAppearance = z.infer<typeof serverAppearanceSchema>;

const storedBytesSchema = z
  .number()
  .int()
  .min(1024 * 1024)
  .max(2 ** 50);
const storedAmountSchema = {
  /** What a browser keeps until the person chooses. Null is the standard. */
  default: storedBytesSchema.nullable(),
  /** The most a person may choose. Null is no maximum. */
  max: storedBytesSchema.nullable(),
};

/**
 * How much a browser keeps of each workspace. It bounds disk space; it does
 * not stop anyone from saving what they can open.
 */
export const browserStoragePolicySchema = z.object({
  text: z.object(storedAmountSchema),
  files: z.object({
    ...storedAmountSchema,
    /** Whether attachments stay in the browser after they were viewed. */
    keep: z.boolean(),
    /** Days an attachment stays without being opened. Null is the standard. */
    days: z.number().int().min(1).max(3650).nullable(),
  }),
});
export type BrowserStoragePolicy = z.infer<typeof browserStoragePolicySchema>;

export const serverBrowserStorageSchema = browserStoragePolicySchema.extend({
  version: z.number().int().nonnegative(),
});
export type ServerBrowserStorage = z.infer<typeof serverBrowserStorageSchema>;

export const serverNoticeSchema = z.object({
  /** One line of plain text. Empty when there is nothing to show. */
  message: z
    .string()
    .trim()
    .max(200)
    .regex(/^\P{Cc}*$/u, 'Use a single line of text.'),
  tone: z.enum(['info', 'warning']),
  version: z.number().int().nonnegative(),
});
export type ServerNotice = z.infer<typeof serverNoticeSchema>;

/** Where people get the app that keeps a workspace on their device. */
export const serverDesktopAppSchema = z.object({
  url: z.url({ protocol: /^https?$/ }),
});
export type ServerDesktopApp = z.infer<typeof serverDesktopAppSchema>;

export const serverConfigSchema = z.object({
  /** Differs when another server has taken over the address of this one. */
  instanceId: z.string().optional(),
  appearance: serverAppearanceSchema.optional(),
  notice: serverNoticeSchema.optional(),
  browserStorage: serverBrowserStorageSchema.optional(),
  name: z.string(),
  avatar: z.string(),
  version: z.string(),
  sha: z.string(),
  ip: z.string().nullable().optional(),
  pathPrefix: z.string().nullable().optional(),
  account: serverAccountConfigSchema.nullable().optional(),
  integrations: serverIntegrationsConfigSchema.optional(),
  /** Left out by a server that does not hand out the app. */
  desktopApp: serverDesktopAppSchema.optional(),
  /** Nobody can sign in until the first operator has registered. */
  awaitingSetup: z.boolean().optional(),
  bodySearch: z.boolean().optional(),
  workspaceBrowse: z.boolean().optional(),
  scopedDocumentSync: z.boolean().optional(),
  chatEnabled: z.boolean().optional(),
  cachedNodeAccess: z.boolean().optional(),
  /** The server can hand back a node's merged state on request. */
  nodeStates: z.boolean().optional(),
  /** A first sync can leave out files, and hand them over on request. */
  filesOnOpen: z.boolean().optional(),
  /** What is archived is left out of the sync, and handed over on request. */
  archives: z.boolean().optional(),
  /** For how long what is deleted can be restored. Not at all if left out. */
  trashDays: z.number().optional(),
  /** Which form of bodies the server can work with. See `BODY_FORM`. */
  bodyForm: z.number().optional(),
  /**
   * A stream does not pass a change that is still being written, and a device
   * can compare what it holds with what the server has.
   */
  nodeCheck: z.boolean().optional(),
});

export type ServerConfig = z.infer<typeof serverConfigSchema>;
