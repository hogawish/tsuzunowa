import { useNavigate } from '@tanstack/react-router';
import { useEffect, useState } from 'react';

import { AuthFrame } from '@colanode/ui/components/auth/auth-frame';
import { Button } from '@colanode/ui/components/ui/button';
import { useMutation } from '@colanode/ui/hooks/use-mutation';
import { ownConfigUrl } from '@colanode/ui/lib/server-config';

/** The way in when the sign-in provider cannot be used. */
export const OperatorLink = () => {
  const navigate = useNavigate();
  const { mutate, isPending } = useMutation();
  const [error, setError] = useState('');
  const [token] = useState(() =>
    new URLSearchParams(window.location.hash.slice(1)).get('token')
  );

  // The link opens an account. Do not leave it in the address bar.
  useEffect(() => {
    if (window.location.hash)
      void navigate({ to: '/auth/operator', hash: '', replace: true });
  }, [navigate]);

  const signIn = (token: string) => {
    setError('');
    void mutate({
      input: { type: 'server.create', url: ownConfigUrl() },
      onError: ({ message }) => setError(message),
      onSuccess: ({ server }) =>
        void mutate({
          input: {
            type: 'provider.login',
            server: server.domain,
            proof: { type: 'operator-link', token },
          },
          onError: ({ message }) => setError(message),
          onSuccess: (output) => {
            if (output.type !== 'success') return;
            const workspace = output.workspaces[0];
            if (workspace)
              void navigate({
                to: '/workspace/$userId',
                params: { userId: workspace.user.id },
              });
            else void navigate({ to: '/create' });
          },
        }),
    });
  };

  return (
    <div className="flex min-h-screen w-full flex-col">
      <AuthFrame>
        <div className="flex w-full flex-col gap-6 text-center">
          <h1 className="text-2xl font-semibold tracking-tight">
            {token ? 'Sign in as a server operator' : 'This link is incomplete'}
          </h1>
          <p className="text-sm text-muted-foreground">
            {token
              ? 'The link from the server works once.'
              : 'Copy the whole link from the server, including the part after #.'}
          </p>
          {token && (
            <Button
              type="button"
              variant="outline"
              disabled={isPending}
              onClick={() => signIn(token)}
            >
              Sign in
            </Button>
          )}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </div>
      </AuthFrame>
    </div>
  );
};
