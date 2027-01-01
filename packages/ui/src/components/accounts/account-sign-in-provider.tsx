import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import type { AccountProof, OwnProviderLink } from '@colanode/core';
import { OwnProofForm } from '@colanode/ui/components/accounts/proof-form';
import { ProviderButton } from '@colanode/ui/components/auth/provider-button';
import { Separator } from '@colanode/ui/components/ui/separator';
import { useServer } from '@colanode/ui/contexts/server';
import { useMutation } from '@colanode/ui/hooks/use-mutation';

/** Connects an account that was here before to the sign-in provider. */
export const AccountSignInProvider = ({
  accountId,
  own,
}: {
  accountId: string;
  own: OwnProviderLink;
}) => {
  const client = useQueryClient();
  const provider = useServer().attributes?.signInProvider;
  const { mutate, isPending } = useMutation();
  const [proof, setProof] = useState<AccountProof>();
  const [error, setError] = useState('');
  if (!provider || !own.provider) return null;

  return (
    <section className="space-y-4" aria-label={own.provider}>
      <h2 className="text-2xl font-semibold tracking-tight">{own.provider}</h2>
      <Separator />
      {own.linkedAt ? (
        <p className="text-sm text-muted-foreground">
          Connected on {new Date(own.linkedAt).toLocaleDateString()}.
        </p>
      ) : (
        <>
          <p className="max-w-sm text-sm text-muted-foreground">
            Connect your account to sign in with {own.provider}. First confirm
            that it is you.
          </p>
          {proof ? (
            <ProviderButton
              provider={provider}
              purpose="link"
              label={`Connect ${own.provider}`}
              disabled={isPending}
              onTicket={(ticket) => {
                setError('');
                const { currentPassword, googleCode } = proof;
                return mutate({
                  input: {
                    type: 'sign-in-provider.change',
                    accountId,
                    change: {
                      action: 'link',
                      ...ticket,
                      currentPassword,
                      googleCode,
                    },
                  },
                  onSuccess: () => void client.invalidateQueries(),
                  onError: ({ message }) => {
                    setProof(undefined);
                    setError(message);
                  },
                });
              }}
            />
          ) : (
            <OwnProofForm
              verification={own.verification}
              disabled={isPending}
              label="Confirm"
              onProof={setProof}
            />
          )}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </>
      )}
    </section>
  );
};
