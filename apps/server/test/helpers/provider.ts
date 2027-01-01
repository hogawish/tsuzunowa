import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
} from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

type Claims = Record<string, unknown>;

export type Person = {
  sub: string;
  email?: string;
  email_verified?: unknown;
  name?: string;
  [claim: string]: unknown;
};

/** How this provider departs from a well-behaved one. */
export type Behavior = {
  /** Changes the ID token. `undefined` leaves a claim out. */
  claims?: (claims: Claims) => Claims;
  /** Which claims are told only when asked, as some providers do. */
  onlyWhenAsked?: string[];
  /** Overrides the answer of the userinfo endpoint. */
  details?: Claims;
  signature?: 'other-key' | 'none';
  withoutIdToken?: boolean;
  /** Accepts the client secret in the body, and only there. */
  secretInBody?: boolean;
  /** Left out by providers that cannot tell when somebody signed in. */
  withoutAuthTime?: boolean;
};

const encode = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString('base64url');

const createKey = () => generateKeyPairSync('rsa', { modulusLength: 2048 });

/** A small OpenID Connect provider on this computer. */
export const startProvider = async () => {
  const key = createKey();
  const otherKey = createKey();
  const codes = new Map<string, { person: Person; query: URLSearchParams }>();
  const tokens = new Map<string, Person>();
  const provider = {
    issuer: '',
    clientId: 'test-client',
    clientSecret: `-_~+%${randomBytes(12).toString('hex')}`,
    behavior: {} as Behavior,
    /** Requests to the token endpoint. */
    exchanges: 0,
    /** Signs somebody in and gives the address the browser is sent to. */
    signIn: (location: string, person: Person) => {
      const query = new URL(location).searchParams;
      const code = randomBytes(16).toString('hex');
      codes.set(code, { person, query });
      const back = new URL(query.get('redirect_uri')!);
      back.searchParams.set('code', code);
      back.searchParams.set('state', query.get('state')!);
      return back;
    },
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };

  const createIdToken = (person: Person, query: URLSearchParams) => {
    const { behavior } = provider;
    const now = Math.floor(Date.now() / 1000);
    let claims: Claims = {
      ...person,
      iss: provider.issuer,
      aud: provider.clientId,
      iat: now,
      exp: now + 300,
      nonce: query.get('nonce'),
      ...(!behavior.withoutAuthTime && { auth_time: now }),
    };
    for (const claim of behavior.onlyWhenAsked ?? []) delete claims[claim];
    claims = behavior.claims?.(claims) ?? claims;
    const unsigned = `${encode({
      alg: behavior.signature === 'none' ? 'none' : 'RS256',
      kid: 'test',
      typ: 'JWT',
    })}.${encode(claims)}`;
    if (behavior.signature === 'none') return `${unsigned}.`;
    const { privateKey } = behavior.signature === 'other-key' ? otherKey : key;
    return `${unsigned}.${sign('sha256', Buffer.from(unsigned), privateKey).toString('base64url')}`;
  };

  const server = http.createServer(async (request, response) => {
    const answer = (body: unknown, status = 200) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    const { pathname } = new URL(request.url!, provider.issuer);
    if (pathname === '/.well-known/openid-configuration')
      return answer({
        issuer: provider.issuer,
        authorization_endpoint: `${provider.issuer}/authorize`,
        token_endpoint: `${provider.issuer}/token`,
        userinfo_endpoint: `${provider.issuer}/userinfo`,
        jwks_uri: `${provider.issuer}/keys`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        token_endpoint_auth_methods_supported: provider.behavior.secretInBody
          ? ['client_secret_basic', 'client_secret_post']
          : ['client_secret_basic'],
      });
    if (pathname === '/keys')
      return answer({
        keys: [
          {
            ...key.publicKey.export({ format: 'jwk' }),
            kid: 'test',
            use: 'sig',
            alg: 'RS256',
          },
        ],
      });
    if (pathname === '/userinfo') {
      const token = request.headers.authorization?.replace(/^Bearer /i, '');
      const person = tokens.get(token ?? '');
      return person
        ? answer({ ...person, ...provider.behavior.details })
        : answer({ error: 'invalid_token' }, 401);
    }
    if (pathname === '/token') {
      provider.exchanges += 1;
      let text = '';
      for await (const part of request) text += part;
      const body = new URLSearchParams(text);
      const [scheme, value = ''] = (request.headers.authorization ?? '').split(
        ' '
      );
      const [clientId, clientSecret] =
        scheme === 'Basic'
          ? Buffer.from(value, 'base64')
              .toString()
              .split(':')
              .map((part) => decodeURIComponent(part))
          : [body.get('client_id'), body.get('client_secret')];
      if (
        (scheme === 'Basic') === provider.behavior.secretInBody ||
        clientId !== provider.clientId ||
        clientSecret !== provider.clientSecret
      )
        return answer({ error: 'invalid_client' }, 401);
      const found = codes.get(body.get('code') ?? '');
      codes.delete(body.get('code') ?? '');
      const challenge = createHash('sha256')
        .update(body.get('code_verifier') ?? '')
        .digest('base64url');
      if (
        !found ||
        found.query.get('code_challenge') !== challenge ||
        found.query.get('redirect_uri') !== body.get('redirect_uri')
      )
        return answer({ error: 'invalid_grant' }, 400);
      const accessToken = randomBytes(16).toString('hex');
      tokens.set(accessToken, found.person);
      return answer({
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: 300,
        ...(!provider.behavior.withoutIdToken && {
          id_token: createIdToken(found.person, found.query),
        }),
      });
    }
    return answer({}, 404);
  });
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve())
  );
  provider.issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return provider;
};
