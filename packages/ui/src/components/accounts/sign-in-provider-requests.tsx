import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import type {
  AccountProof,
  ProviderLinkRequest,
  SignInProviderOverview,
} from '@colanode/core';
import { ProofForm } from '@colanode/ui/components/accounts/proof-form';
import { Button } from '@colanode/ui/components/ui/button';
import { useMutation } from '@colanode/ui/hooks/use-mutation';

type Choice = {
  request: ProviderLinkRequest;
  account: ProviderLinkRequest['accounts'][number];
};

/** People the provider let in whose account only an operator can point out. */
export const SignInProviderRequests = ({
  accountId,
  overview,
}: {
  accountId: string;
  overview: SignInProviderOverview;
}) => {
  const client = useQueryClient();
  const { mutate, isPending } = useMutation();
  const [choice, setChoice] = useState<Choice>();
  const [error, setError] = useState('');

  const save = (
    change:
      | ({
          action: 'approve';
          id: string;
          accountId: string;
          replace: boolean;
        } & AccountProof)
      | { action: 'decline'; id: string }
  ) => {
    setError('');
    void mutate({
      input: { type: 'sign-in-provider.change', accountId, change },
      onSuccess: () => {
        setChoice(undefined);
        void client.invalidateQueries();
      },
      onError: ({ message }) => setError(message),
    });
  };

  return (
    <div className="space-y-3 text-sm">
      <h4 className="font-medium">Waiting to be connected</h4>
      <ul className="space-y-3">
        {overview.requests.map((request) => (
          <li key={request.id} className="space-y-3 rounded-md border p-3">
            <div>
              <p className="font-medium">
                {request.name ?? request.email} · {request.email}
              </p>
              <p className="text-muted-foreground">
                Signed in with {overview.active?.name} on{' '}
                {new Date(request.requestedAt).toLocaleString()}
              </p>
              {!request.isTrusted && (
                <p>
                  The provider did not confirm this address. Ask the person
                  before you connect them.
                </p>
              )}
            </div>
            {choice?.request.id === request.id ? (
              <div className="space-y-3">
                <p>
                  {request.name ?? request.email} gets the account of{' '}
                  {choice.account.name} ({choice.account.email}) with everything
                  in it.
                </p>
                {choice.account.isLinked && (
                  <p>
                    The account is connected to another sign-in now. That one
                    stops working, and every device is signed out. Go on only if
                    it is the same person.
                  </p>
                )}
                {!choice.account.isConfirmed && (
                  <p>
                    Nobody has confirmed this account yet. A password set for it
                    stops working.
                  </p>
                )}
                <ProofForm
                  accountId={accountId}
                  action="sign-in-provider"
                  verification={overview.verification}
                  disabled={isPending}
                  label="Connect"
                  onProof={(proof) =>
                    save({
                      action: 'approve',
                      id: request.id,
                      accountId: choice.account.id,
                      replace: choice.account.isLinked,
                      ...proof,
                    })
                  }
                />
                <Button
                  variant="outline"
                  disabled={isPending}
                  onClick={() => setChoice(undefined)}
                >
                  Cancel
                </Button>
              </div>
            ) : (
              <div className="flex flex-wrap gap-2">
                {request.accounts.map((account) =>
                  account.isOperator ? (
                    <p key={account.id} className="basis-full">
                      {account.name} is a server operator and has to connect
                      this account themselves.
                    </p>
                  ) : (
                    <Button
                      key={account.id}
                      variant="outline"
                      size="sm"
                      disabled={isPending}
                      onClick={() => {
                        setError('');
                        setChoice({ request, account });
                      }}
                    >
                      Connect to {account.name} ({account.email})
                    </Button>
                  )
                )}
                <Button
                  variant="outline"
                  size="sm"
                  disabled={isPending}
                  aria-label={`Dismiss ${request.email}`}
                  onClick={() => save({ action: 'decline', id: request.id })}
                >
                  Dismiss
                </Button>
              </div>
            )}
          </li>
        ))}
      </ul>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
    </div>
  );
};
