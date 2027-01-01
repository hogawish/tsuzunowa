import { useState } from 'react';

import type { Server } from '@colanode/client/types';
import type { LoginSuccessOutput, ProviderLinkNeeded } from '@colanode/core';
import { ProviderButton } from '@colanode/ui/components/auth/provider-button';
import { useMutation } from '@colanode/ui/hooks/use-mutation';

/** Nothing at all on a server without a sign-in provider. */
export const ProviderLogin = ({
  server,
  accountId,
  onLink,
  onSuccess,
}: {
  server: Server;
  /** Set to sign in again on an account that this device already has. */
  accountId?: string;
  onLink: (needed: ProviderLinkNeeded) => void;
  onSuccess?: (output: LoginSuccessOutput) => void;
}) => {
  const { mutate, isPending } = useMutation();
  const [error, setError] = useState('');
  const provider = server.attributes.signInProvider;
  if (!provider) return null;

  return (
    <div className="space-y-2">
      <ProviderButton
        provider={provider}
        purpose="sign-in"
        label={`Continue with ${provider.name}`}
        className="w-full"
        disabled={isPending}
        onTicket={(ticket) => {
          setError('');
          return mutate({
            input: {
              type: 'provider.login',
              server: server.domain,
              accountId,
              proof: { type: 'ticket', ...ticket },
            },
            onSuccess: (output) =>
              output.type === 'link' ? onLink(output) : onSuccess?.(output),
            onError: ({ message }) => setError(message),
          });
        }}
      />
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
};
