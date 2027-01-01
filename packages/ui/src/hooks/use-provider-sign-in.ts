import { useEffect, useRef, useState } from 'react';

import type {
  ProviderPurpose,
  ProviderTicketInput,
  ServerSignInProvider,
} from '@colanode/core';
import { useApp } from '@colanode/ui/contexts/app';
import {
  prepareProviderSignIn,
  providerProblems,
  type ProviderSignIn,
} from '@colanode/ui/lib/provider-sign-in';

/**
 * Signs somebody in at the provider and hands over the ticket. `before` runs
 * first and can stop it by returning false.
 */
export const useProviderSignIn = (
  provider?: Pick<ServerSignInProvider, 'startUrl' | 'webOrigin'> | null,
  /** Told instead of showing it here when the person came back without one. */
  onProblem?: (message: string) => void
) => {
  const isWeb = useApp().type === 'web';
  const [isWaiting, setIsWaiting] = useState(false);
  const [error, setError] = useState<string>();
  const current = useRef<ProviderSignIn>(undefined);

  useEffect(() => () => current.current?.cancel(), []);

  // The provider sends browsers back to one address. A page of another one
  // would never hear the answer.
  const elsewhere =
    provider &&
    (isWeb
      ? provider.webOrigin !== window.location.origin
      : !window.colanode.providerSignIn)
      ? provider.webOrigin
      : null;

  const start = async (
    purpose: ProviderPurpose,
    onTicket: (ticket: ProviderTicketInput) => void | Promise<unknown>,
    before?: (challenge: string) => Promise<boolean>
  ) => {
    if (!provider || elsewhere) return;
    setError(undefined);
    current.current?.cancel();
    current.current = undefined;
    const preparing = prepareProviderSignIn();
    if (!preparing) {
      setError(
        'Your browser did not open the window. Allow it, then try again.'
      );
      return;
    }
    setIsWaiting(true);
    let signIn: ProviderSignIn | undefined;
    try {
      signIn = await preparing;
      current.current = signIn;
      if (before && !(await before(signIn.challenge))) {
        signIn.cancel();
        return;
      }
      const answer = await signIn.open(provider, purpose);
      if (current.current !== signIn) return;
      if ('problem' in answer)
        (onProblem ?? setError)(providerProblems[answer.problem]);
      else await onTicket(answer);
    } catch {
      signIn?.cancel();
      setError(providerProblems.failed);
    } finally {
      // A newer attempt has taken over otherwise.
      if (!signIn || current.current === signIn) {
        current.current = undefined;
        setIsWaiting(false);
      }
    }
  };

  const cancel = () => {
    current.current?.cancel();
    current.current = undefined;
    setIsWaiting(false);
    onProblem?.(providerProblems.cancelled);
  };

  return { start, cancel, isWaiting, error, elsewhere };
};
