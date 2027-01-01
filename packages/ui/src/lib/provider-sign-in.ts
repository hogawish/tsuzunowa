import {
  type ProviderPurpose,
  providerProblemSchema,
  type ProviderProblem,
  type ServerSignInProvider,
} from '@colanode/core';
import type { ProviderAnswer } from '@colanode/ui/window';

const CHANNEL = 'tsuzunowa-sign-in';
export const PROVIDER_RETURN_PATH = '/auth/provider';

export const providerProblems: Record<ProviderProblem, string> = {
  cancelled: 'The sign-in was cancelled.',
  expired: 'The sign-in took too long, or was started elsewhere. Try again.',
  failed: 'The sign-in did not work. Try again, or ask your administrator.',
  'not-allowed': 'This account cannot be used here. Ask your administrator.',
  'two-step':
    'Your organization asks for a second step when you sign in. Set it up there, then try again.',
  unavailable:
    'The sign-in page cannot be reached now. Try again later, or ask your administrator.',
};

const encode = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');

/**
 * One sign-in at the provider. `open` waits for the answer. In the browser it
 * happens in a window of its own, so this page keeps what is being typed.
 */
export type ProviderSignIn = {
  challenge: string;
  open: (
    provider: Pick<ServerSignInProvider, 'startUrl'>,
    purpose: ProviderPurpose
  ) => Promise<ProviderAnswer>;
  cancel: () => void;
};

const prepareInBrowser = async (
  opened: Window | null
): Promise<ProviderSignIn> => {
  // Stays in the memory of this page. The answer is of no use without it.
  const verifier = encode(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = encode(
    new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
    )
  );
  const ended = new AbortController();
  return {
    challenge,
    cancel: () => {
      ended.abort();
      opened?.close();
    },
    open: ({ startUrl }, purpose) =>
      new Promise((resolve) => {
        if (!opened || ended.signal.aborted) {
          resolve({ problem: 'cancelled' });
          return;
        }
        const channel = new BroadcastChannel(CHANNEL);
        const finish = (answer: ProviderAnswer) => {
          channel.close();
          resolve(answer);
        };
        ended.signal.addEventListener('abort', () =>
          finish({ problem: 'cancelled' })
        );
        channel.onmessage = ({
          data,
        }: MessageEvent<Record<string, string>>) => {
          if (data.for !== challenge) return;
          finish(
            data.ticket
              ? { ticket: data.ticket, verifier }
              : {
                  problem:
                    providerProblemSchema.safeParse(data.problem).data ??
                    'failed',
                }
          );
        };
        // The provider's page gets no hold on this one.
        opened.opener = null;
        const url = new URL(startUrl);
        url.searchParams.set('purpose', purpose);
        url.searchParams.set('challenge', challenge);
        opened.location.replace(url);
      }),
  };
};

/**
 * Has to be called from the click itself, because browsers open a window only
 * then. Null when the browser did not open one.
 */
export const prepareProviderSignIn = (): Promise<ProviderSignIn> | null => {
  const desktop = window.colanode.providerSignIn;
  if (desktop)
    return desktop.prepare().then(({ id, challenge }) => ({
      challenge,
      open: ({ startUrl }, purpose) => desktop.open({ id, startUrl, purpose }),
      cancel: () => void desktop.cancel(id),
    }));
  const opened = window.open(
    'about:blank',
    '_blank',
    'popup,width=520,height=720'
  );
  return opened && prepareInBrowser(opened);
};

/**
 * Runs in the window that the provider sent back, without starting the app.
 * Gives the answer to the page that waits for it.
 */
export const returnFromProvider = (): boolean => {
  if (window.location.pathname !== PROVIDER_RETURN_PATH) return false;
  const answer = Object.fromEntries(
    new URLSearchParams(window.location.hash.slice(1))
  );
  window.history.replaceState(null, '', PROVIDER_RETURN_PATH);
  const problem = providerProblemSchema.safeParse(answer.problem).data;
  const text = document.createElement('p');
  text.setAttribute('role', 'status');
  text.style.cssText =
    'font-family: system-ui, sans-serif; margin: 20vh auto 0; max-width: 24rem; padding: 0 1.5rem; text-align: center;';
  text.textContent = answer.ticket
    ? 'You can close this window and go back to Tsuzunowa.'
    : `${providerProblems[problem ?? 'expired']} You can close this window.`;
  document.body.replaceChildren(text);
  if (answer.for) {
    const channel = new BroadcastChannel(CHANNEL);
    channel.postMessage(answer);
    channel.close();
    window.close();
  }
  return true;
};
