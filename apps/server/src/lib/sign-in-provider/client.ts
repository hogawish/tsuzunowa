import * as oidc from 'openid-client';

import type { SignInProviderSettings } from '@colanode/core';
import { createLogger } from '@colanode/server/lib/logger';
import { isSafeAddress } from '@colanode/server/lib/sign-in-provider/address';

const TIMEOUT_SECONDS = 10;
const KEEP_MS = 10 * 60 * 1000;
const FRESH_TOLERANCE_SECONDS = 60;

const logger = createLogger('server:sign-in-provider');

export type ProviderClient = Pick<
  SignInProviderSettings,
  'issuer' | 'clientId'
> & { clientSecret: string };

/** What the provider says about the person who signed in. */
export type ProviderPerson = {
  issuer: string;
  subject: string;
  stableId: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
};

export type PersonProblem = 'failed' | 'not-allowed' | 'two-step';

// Issuers that serve every organization alike. The claim says which one the
// person belongs to, and only the organization's own domains are let in.
const SHARED_ISSUERS: Record<string, string> = {
  'https://accounts.google.com': 'hd',
};

const MULTI_TENANT = /\/(?:common|organizations|consumers|\{[^/]*\})(?:\/|$)/i;

export type IssuerProblem = 'address' | 'shared' | 'domains';

export const findIssuerProblem = ({
  issuer,
  emailDomains,
}: Pick<
  SignInProviderSettings,
  'issuer' | 'emailDomains'
>): IssuerProblem | null => {
  if (!isSafeAddress(issuer)) return 'address';
  const url = new URL(issuer);
  if (url.search || url.hash) return 'address';
  if (
    MULTI_TENANT.test(url.pathname) &&
    /(?:^|\.)(?:microsoftonline\.com|microsoftonline\.us|partner\.microsoftonline\.cn|sts\.windows\.net)$/.test(
      url.hostname
    )
  )
    return 'shared';
  if (SHARED_ISSUERS[issuer.replace(/\/+$/, '')] && emailDomains.length === 0)
    return 'domains';
  return null;
};

const connect = async ({
  issuer,
  clientId,
  clientSecret,
}: ProviderClient): Promise<oidc.Configuration> => {
  const insecure = new URL(issuer).protocol === 'http:';
  let basic = true;
  const configuration = await oidc.discovery(
    new URL(issuer),
    clientId,
    undefined,
    // Decided once the provider has said what it accepts. In the header, some
    // characters have to be encoded, which not every provider undoes. So the
    // body is used where possible, and the header where nothing is said, as the
    // standard asks for.
    (as, client, body, headers) =>
      (basic ? oidc.ClientSecretBasic : oidc.ClientSecretPost)(clientSecret)(
        as,
        client,
        body,
        headers
      ),
    {
      timeout: TIMEOUT_SECONDS,
      execute: [
        // The library leaves out the signature of a token that came straight
        // from the provider. This server always checks it.
        oidc.enableNonRepudiationChecks,
        // findIssuerProblem allows http for this computer only.
        ...(insecure ? [oidc.allowInsecureRequests] : []),
      ],
    }
  );
  const metadata = configuration.serverMetadata();
  const methods = metadata.token_endpoint_auth_methods_supported;
  basic = !methods?.includes('client_secret_post');
  for (const address of [
    metadata.issuer,
    metadata.authorization_endpoint,
    metadata.token_endpoint,
    metadata.jwks_uri,
  ])
    if (!address || !isSafeAddress(address))
      throw new Error('The provider names an address that is not safe to use.');
  return configuration;
};

let kept: { key: string; until: number; value: oidc.Configuration } | null =
  null;

/** Keeps the provider's description for a while. A new secret is a new key. */
export const connectProvider = async (
  client: ProviderClient,
  keepAs?: string
): Promise<oidc.Configuration> => {
  if (!keepAs) return connect(client);
  if (kept?.key === keepAs && kept.until > Date.now()) return kept.value;
  const value = await connect(client);
  kept = { key: keepAs, until: Date.now() + KEEP_MS, value };
  return value;
};

/** Only what helps to find the cause. Codes, tokens and secrets stay out. */
export const logProviderFailure = (step: string, error: unknown) => {
  const {
    name,
    code,
    error: answer,
  } = (error ?? {}) as {
    name?: string;
    code?: string;
    error?: unknown;
  };
  logger.warn(
    {
      step,
      name,
      code,
      answer:
        typeof answer === 'string' && /^[\w-]{1,60}$/.test(answer)
          ? answer
          : undefined,
    },
    'The sign-in provider did not complete a sign-in'
  );
};

export type Request = {
  state: string;
  nonce: string;
  codeVerifier: string;
  /** The person has to sign in again, whatever the provider remembers. */
  fresh: boolean;
};

export const buildSignInAddress = async (
  configuration: oidc.Configuration,
  settings: SignInProviderSettings,
  redirectUri: string,
  request: Request
): Promise<URL> =>
  oidc.buildAuthorizationUrl(configuration, {
    redirect_uri: redirectUri,
    scope: 'openid profile email',
    state: request.state,
    nonce: request.nonce,
    code_challenge: await oidc.calculatePKCECodeChallenge(request.codeVerifier),
    code_challenge_method: 'S256',
    ...(settings.twoStepMark?.request && {
      acr_values: settings.twoStepMark.request,
    }),
    ...(request.fresh && { prompt: 'login', max_age: '0' }),
  });

const text = (value: unknown) =>
  typeof value === 'string' && value.trim() ? value.trim() : null;

const hasTwoStepMark = (
  { claim, values }: NonNullable<SignInProviderSettings['twoStepMark']>,
  claims: Record<string, unknown>
) => {
  const found = claims[claim];
  return (Array.isArray(found) ? found : [found]).some(
    (value) => typeof value === 'string' && values.includes(value)
  );
};

/** Exchanges the provider's answer. Rejects when anything does not match. */
export const readPerson = async (
  configuration: oidc.Configuration,
  settings: SignInProviderSettings,
  answer: URL,
  request: Request & { startedAt: number }
): Promise<ProviderPerson | { problem: PersonProblem }> => {
  // The library checks state, issuer, audience, nonce, lifetime, signature and
  // the proof for the code. It fails unless there is an ID token.
  const tokens = await oidc.authorizationCodeGrant(configuration, answer, {
    expectedState: request.state,
    expectedNonce: request.nonce,
    pkceCodeVerifier: request.codeVerifier,
    idTokenExpected: true,
    // Also checked by the library, which then insists on auth_time: signed in
    // since this request began, give or take the difference of two clocks.
    ...(request.fresh && {
      maxAge:
        Math.ceil((Date.now() - request.startedAt) / 1000) +
        FRESH_TOLERANCE_SECONDS,
    }),
  });
  const claims = tokens.claims();
  if (!claims || claims.iss !== settings.issuer) return { problem: 'failed' };
  if (settings.twoStepMark && !hasTwoStepMark(settings.twoStepMark, claims))
    return { problem: 'two-step' };

  // What the provider says about a person is always read from both places. The
  // library compares the subject.
  let details: Record<string, unknown> = claims;
  if (configuration.serverMetadata().userinfo_endpoint) {
    const asked = await oidc.fetchUserInfo(
      configuration,
      tokens.access_token,
      claims.sub
    );
    // What was checked is the address in the same answer, and no other.
    const whole =
      claims.email_verified !== undefined && asked.email === undefined;
    if (
      claims.email !== undefined &&
      !whole &&
      text(asked.email)?.toLowerCase() !== text(claims.email)?.toLowerCase()
    )
      return { problem: 'failed' };
    details = { ...asked, ...claims };
  }

  const email = text(details.email)?.toLowerCase() ?? null;
  const organizationClaim = SHARED_ISSUERS[settings.issuer];
  if (
    organizationClaim &&
    !settings.emailDomains.includes(
      text(claims[organizationClaim])?.toLowerCase() ?? ''
    )
  )
    return { problem: 'not-allowed' };
  return {
    issuer: claims.iss,
    subject: claims.sub,
    stableId: text(claims.oid) ?? claims.sub,
    email: email && /^[^\s@]+@[^\s@]+$/.test(email) ? email : null,
    // Some providers send the word instead of the value. That is not a yes.
    emailVerified: details.email_verified === true,
    name: text(details.name) ?? text(details.preferred_username),
  };
};
