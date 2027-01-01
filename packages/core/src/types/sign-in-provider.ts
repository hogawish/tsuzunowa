import { z } from 'zod/v4';

import { loginSuccessOutputSchema } from '@colanode/core/types/auth';

/** Who may only sign in through the provider. Each step includes the last. */
export const providerRequirementSchema = z.enum([
  'optional',
  'operators',
  'organization',
  'everyone',
]);
export type ProviderRequirement = z.infer<typeof providerRequirementSchema>;

const line = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^\P{Cc}*$/u, 'Use a single line of text.');

export const providerNameSchema = line(60);

export const emailDomainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/,
    'Enter domains such as example.com.'
  );

export const twoStepMarkSchema = z.strictObject({
  /** Sent as acr_values. A provider may ignore it, so the answer is checked. */
  request: line(200).nullable(),
  claim: z.enum(['acr', 'amr']),
  /** One of these has to be in the claim. */
  values: z.array(line(200)).min(1).max(10),
});
export type TwoStepMark = z.infer<typeof twoStepMarkSchema>;

export const signInProviderSettingsSchema = z.strictObject({
  /** Shown on the button people sign in with. */
  name: providerNameSchema,
  issuer: z.url().max(500),
  clientId: line(300),
  /** The organization's own domains. */
  emailDomains: z.array(emailDomainSchema).max(50),
  /**
   * Why an address from the provider can be relied on: it says that it checked
   * the address, or its administrators hand out the addresses.
   */
  emailTrust: z.enum(['verified-claim', 'administrator-managed']),
  /**
   * What is asked for before an important change. `same-person` is for providers
   * that cannot ask for a fresh sign-in.
   */
  confirmation: z.enum(['fresh-sign-in', 'same-person']),
  twoStepMark: twoStepMarkSchema.nullable(),
  required: providerRequirementSchema,
  /** For people who must use the provider. Null does not ask again. */
  signInAgainAfterDays: z.number().int().min(1).max(3650).nullable(),
});
export type SignInProviderSettings = z.infer<
  typeof signInProviderSettingsSchema
>;

export const DEFAULT_SIGN_IN_AGAIN_DAYS = 7;

/** These change without a new sign-in at the provider. */
export const signInProviderPolicyKeys = [
  'name',
  'required',
  'signInAgainAfterDays',
] as const satisfies (keyof SignInProviderSettings)[];

/** What every visitor may know before signing in. */
export const serverSignInProviderSchema = z.object({
  name: z.string(),
  /** Where a browser starts to sign in. */
  startUrl: z.string(),
  /** Where the web app has to be open for the sign-in to come back to it. */
  webOrigin: z.string(),
  /** False when everybody has to use the provider. */
  otherWays: z.boolean(),
});
export type ServerSignInProvider = z.infer<typeof serverSignInProviderSchema>;

/** Random bytes, or their SHA-256, in base64url. */
export const providerSecretSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const providerPurposeSchema = z.enum([
  'sign-in',
  'link',
  'confirm',
  'activate',
]);
export type ProviderPurpose = z.infer<typeof providerPurposeSchema>;

export const providerStartQuerySchema = z.strictObject({
  purpose: providerPurposeSchema,
  /** SHA-256 of a secret that stays with the app that started this. */
  challenge: providerSecretSchema,
  /** Desktop app: where it waits on the person's own computer. */
  port: z.coerce.number().int().min(1024).max(65535).optional(),
});

/** Short codes. The provider's own words stay in the server's log. */
export const providerProblemSchema = z.enum([
  'cancelled',
  'expired',
  'failed',
  'not-allowed',
  'two-step',
  'unavailable',
]);
export type ProviderProblem = z.infer<typeof providerProblemSchema>;

export const providerTicketInputSchema = z.strictObject({
  ticket: providerSecretSchema,
  verifier: providerSecretSchema,
});
export type ProviderTicketInput = z.infer<typeof providerTicketInputSchema>;

/** An account with this address exists. Its owner has to confirm once. */
export const providerLinkNeededSchema = z.object({
  type: z.literal('link'),
  link: providerSecretSchema,
  email: z.string(),
});

export type ProviderLinkNeeded = z.infer<typeof providerLinkNeededSchema>;

export const providerSignInOutputSchema = z.discriminatedUnion('type', [
  loginSuccessOutputSchema,
  providerLinkNeededSchema,
]);
export type ProviderSignInOutput = z.infer<typeof providerSignInOutputSchema>;

/** One way to prove who one is before an important change. */
export const accountProofSchema = z.strictObject({
  currentPassword: z.string().min(1).optional(),
  googleCode: z.string().min(1).optional(),
  providerConfirmation: providerSecretSchema.optional(),
});
export type AccountProof = z.infer<typeof accountProofSchema>;

export const accountVerificationSchema = z.object({
  password: z.boolean(),
  google: z.boolean(),
  /** The name of the provider when it can be used to confirm. */
  provider: z.string().nullish(),
  /** Signed in with a link from the server a moment ago. Nothing to enter. */
  serverLink: z.boolean().optional(),
});
export type AccountVerification = z.infer<typeof accountVerificationSchema>;

export const providerLinkInputSchema = z.strictObject({
  link: providerSecretSchema,
  currentPassword: z.string().min(1).optional(),
  googleCode: z.string().min(1).optional(),
});
/** Asks an operator, for people who cannot confirm it themselves. */
export const providerLinkRequestInputSchema = z.strictObject({
  link: providerSecretSchema,
});

export type ProviderLinkInput = z.infer<typeof providerLinkInputSchema>;

/** What a confirmation may be used for. It fits one of them only. */
export const confirmedActionSchema = z.enum([
  'server-operators',
  'ip-restriction',
  'sign-in-provider',
]);
export type ConfirmedAction = z.infer<typeof confirmedActionSchema>;

export const providerConfirmInputSchema = providerTicketInputSchema.extend({
  action: confirmedActionSchema,
});
export type ProviderConfirmInput = z.infer<typeof providerConfirmInputSchema>;

export const providerConfirmOutputSchema = z.object({
  providerConfirmation: providerSecretSchema,
});

export const ownProviderLinkSchema = z.object({
  provider: z.string().nullable(),
  linkedAt: z.string().nullable(),
  required: z.boolean(),
  verification: accountVerificationSchema,
});
export type OwnProviderLink = z.infer<typeof ownProviderLinkSchema>;

export const providerActivationInputSchema = accountProofSchema.extend({
  settings: signInProviderSettingsSchema,
  /** Left out to keep the one that is stored for this issuer and client. */
  clientSecret: z.string().min(1).max(2000).optional(),
  expectedVersion: z.number().int().nonnegative(),
  challenge: providerSecretSchema,
});
export type ProviderActivationInput = z.infer<
  typeof providerActivationInputSchema
>;

export const providerPolicyInputSchema = accountProofSchema.extend({
  name: providerNameSchema,
  required: providerRequirementSchema,
  signInAgainAfterDays: signInProviderSettingsSchema.shape.signInAgainAfterDays,
  expectedVersion: z.number().int().nonnegative(),
});
export type ProviderPolicyInput = z.infer<typeof providerPolicyInputSchema>;

export const providerDisconnectInputSchema = accountProofSchema.extend({
  expectedVersion: z.number().int().nonnegative(),
});
export type ProviderDisconnectInput = z.infer<
  typeof providerDisconnectInputSchema
>;

export const providerPreviewInputSchema = z.strictObject({
  required: providerRequirementSchema,
  emailDomains: z.array(emailDomainSchema).max(50),
  signInAgainAfterDays: signInProviderSettingsSchema.shape.signInAgainAfterDays,
});
export type ProviderPreviewInput = z.infer<typeof providerPreviewInputSchema>;

/** What happens to people when a requirement is saved. */
export type ProviderPreview = {
  people: number;
  notLinked: number;
  sessions: number;
  keys: number;
};

/** Somebody who got in at the provider and has to be matched by hand. */
export type ProviderLinkRequest = {
  id: string;
  name: string | null;
  email: string;
  /** False when the provider did not say that the address is theirs. */
  isTrusted: boolean;
  requestedAt: string;
  accounts: {
    id: string;
    name: string;
    email: string;
    /** Otherwise a password set for it may be somebody else's. */
    isConfirmed: boolean;
    /** Connected to another sign-in at the provider. */
    isLinked: boolean;
    /** Only they themselves can connect it. */
    isOperator: boolean;
  }[];
};

export const providerRequestApprovalSchema = accountProofSchema.extend({
  id: z.uuid(),
  accountId: z.string().min(1).max(30),
  /** Take the account from the sign-in it is connected to now. */
  replace: z.boolean(),
});
export type ProviderRequestApproval = z.infer<
  typeof providerRequestApprovalSchema
>;

export const providerRequestDeclineSchema = z.strictObject({ id: z.uuid() });

export type ProviderChangeAction =
  | 'connected'
  | 'changed'
  | 'disconnected'
  | 'linked'
  | 'unlinked'
  | 'link-created'
  | 'link-used';

export type SignInProviderOverview = {
  version: number;
  active: SignInProviderSettings | null;
  /** When the stored client secret was entered. Never the secret itself. */
  secretSetAt: string | null;
  /** The address to register at the provider. */
  callbackUrl: string;
  /** Where a browser starts to sign in. */
  startUrl: string;
  webOrigin: string;
  /** Why this server cannot be connected yet. */
  obstacle: 'not-https' | 'no-key' | null;
  linkedPeople: number;
  selfLinked: boolean;
  verification: AccountVerification;
  requests: ProviderLinkRequest[];
  history: {
    sequence: number;
    action: ProviderChangeAction;
    actorName: string | null;
    subjectName: string | null;
    /** The settings that changed, never their values. */
    fields: string[];
    changedAt: string;
  }[];
};

/** Opens a session for one operator when the provider cannot be used. */
export const operatorLinkInputSchema = z.strictObject({
  token: providerSecretSchema,
});
export type OperatorLinkInput = z.infer<typeof operatorLinkInputSchema>;
