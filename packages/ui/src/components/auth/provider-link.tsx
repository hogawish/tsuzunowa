import { useId, useState } from 'react';

import type { Server } from '@colanode/client/types';
import type { LoginSuccessOutput, ProviderLinkNeeded } from '@colanode/core';
import { GoogleLogin } from '@colanode/ui/components/auth/google-login';
import { Button } from '@colanode/ui/components/ui/button';
import { Input } from '@colanode/ui/components/ui/input';
import { AuthContext } from '@colanode/ui/contexts/auth';
import { useMutation } from '@colanode/ui/hooks/use-mutation';

/** The owner of an account that was here before connects it once. */
export const ProviderLink = ({
  server,
  needed,
  accountId,
  onSuccess,
  onBack,
}: {
  server: Server;
  needed: ProviderLinkNeeded;
  accountId?: string;
  onSuccess?: (output: LoginSuccessOutput) => void;
  onBack: () => void;
}) => {
  const id = useId();
  const { mutate, isPending } = useMutation();
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [asked, setAsked] = useState(false);

  const confirm = (
    proof: { currentPassword: string } | { googleCode: string }
  ) => {
    if (isPending) return;
    setError('');
    void mutate({
      input: {
        type: 'provider.login',
        server: server.domain,
        accountId,
        proof: { type: 'link', link: needed.link, ...proof },
      },
      onSuccess: (output) => {
        if (output.type === 'success') onSuccess?.(output);
      },
      onError: ({ message }) => setError(message),
    });
  };

  if (asked)
    return (
      <p role="status" className="text-sm">
        Your administrator can see your request. Once they have connected your
        account, sign in again.
      </p>
    );

  return (
    <div className="space-y-4">
      <p className="text-sm">
        There already is an account for {needed.email}. Confirm that it is
        yours, and {server.attributes.signInProvider?.name ?? 'this sign-in'}{' '}
        opens it from now on.
      </p>
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          confirm({ currentPassword: password });
        }}
      >
        <label htmlFor={id} className="text-sm">
          The password you have used here
        </label>
        <Input
          id={id}
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <Button
          type="submit"
          variant="outline"
          className="w-full"
          disabled={isPending || !password}
        >
          Confirm
        </Button>
      </form>
      <AuthContext.Provider value={{ server }}>
        <GoogleLogin
          context="login"
          isPending={isPending}
          onLogin={(code) => confirm({ googleCode: code })}
        />
      </AuthContext.Provider>
      <Button
        type="button"
        variant="link"
        className="w-full text-muted-foreground"
        disabled={isPending}
        onClick={() => {
          setError('');
          void mutate({
            input: {
              type: 'provider.link.ask',
              server: server.domain,
              link: needed.link,
            },
            onSuccess: () => setAsked(true),
            onError: ({ message }) => setError(message),
          });
        }}
      >
        I cannot confirm it. Ask the administrator
      </Button>
      <Button
        type="button"
        variant="link"
        className="w-full text-muted-foreground"
        onClick={onBack}
      >
        Back to login
      </Button>
    </div>
  );
};
