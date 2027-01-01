import { createHash, randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import {
  type ProviderProblem,
  providerProblemSchema,
  type ProviderPurpose,
  providerPurposeSchema,
  providerSecretSchema,
} from '@colanode/core';

type Answer =
  | { ticket: string; verifier: string }
  | { problem: ProviderProblem };

type SignIn = {
  verifier: string;
  challenge: string;
  end?: (answer: Answer) => void;
};

const WAIT_MS = 10 * 60 * 1000;
const PAGE = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Tsuzunowa</title><body style="font-family:system-ui,sans-serif;text-align:center;margin-top:20vh"><p>You can close this page and go back to Tsuzunowa.</p></body></html>`;

/**
 * Signs in with the person's own browser. The answer comes back to an address
 * on this computer, which is open only while the app waits.
 */
export class ProviderSignInService {
  private readonly signIns = new Map<string, SignIn>();

  constructor(
    private readonly openInBrowser: (address: string) => void,
    /** Only addresses that a known server gave as its own. */
    private readonly isKnownStart: (address: string) => boolean
  ) {}

  /** The secret stays here until it goes to the server with the answer. */
  public prepare() {
    const id = randomUUID();
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    this.signIns.set(id, { verifier, challenge });
    return { id, challenge };
  }

  public cancel(id: string) {
    const signIn = this.signIns.get(id);
    this.signIns.delete(id);
    signIn?.end?.({ problem: 'cancelled' });
  }

  public async open(input: {
    id: string;
    startUrl: string;
    purpose: ProviderPurpose;
  }): Promise<Answer> {
    const signIn = this.signIns.get(input.id);
    const purpose = providerPurposeSchema.safeParse(input.purpose).data;
    if (!signIn || signIn.end) return { problem: 'cancelled' };
    if (!purpose || !this.isKnownStart(input.startUrl))
      return { problem: 'failed' };
    return new Promise<Answer>((resolve) => {
      let host = '';
      const server = http.createServer((request, response) => {
        const url = new URL(request.url ?? '/', 'http://127.0.0.1');
        // A web page must not reach this under a name of its own.
        if (
          request.method !== 'GET' ||
          request.headers.host !== host ||
          url.pathname !== '/'
        ) {
          response.writeHead(404, { Connection: 'close' }).end();
          return;
        }
        const ticket = providerSecretSchema.safeParse(
          url.searchParams.get('ticket')
        ).data;
        const problem = providerProblemSchema.safeParse(
          url.searchParams.get('problem')
        ).data;
        if (!ticket && !problem) {
          response.writeHead(404, { Connection: 'close' }).end();
          return;
        }
        response.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy':
            "default-src 'none'; style-src 'unsafe-inline'",
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
          Connection: 'close',
        });
        response.end(PAGE);
        end(
          ticket
            ? { ticket, verifier: signIn.verifier }
            : { problem: problem ?? 'failed' }
        );
      });
      const end = (answer: Answer) => {
        clearTimeout(timer);
        this.signIns.delete(input.id);
        server.close();
        resolve(answer);
      };
      const timer = setTimeout(() => end({ problem: 'expired' }), WAIT_MS);
      signIn.end = end;
      server.on('error', () => end({ problem: 'failed' }));
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address() as AddressInfo;
        host = `127.0.0.1:${port}`;
        const address = new URL(input.startUrl);
        address.searchParams.set('purpose', purpose);
        address.searchParams.set('challenge', signIn.challenge);
        address.searchParams.set('port', String(port));
        this.openInBrowser(address.toString());
      });
    });
  }
}
