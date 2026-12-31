import { useNavigate } from '@tanstack/react-router';
import { useEffect, useState } from 'react';

import { AuthFrame } from '@colanode/ui/components/auth/auth-frame';
import { Button } from '@colanode/ui/components/ui/button';
import { Input } from '@colanode/ui/components/ui/input';
import { Label } from '@colanode/ui/components/ui/label';
import { useMutation } from '@colanode/ui/hooks/use-mutation';
import { ownConfigUrl, readServerConfig } from '@colanode/ui/lib/server-config';

/** The way in when the sign-in provider cannot be used. */
export const OperatorLink = () => {
  const navigate = useNavigate();
  const { mutate, isPending } = useMutation();
  const [error, setError] = useState('');
  // Asked for only when the server is not at the address of this page.
  const [address, setAddress] = useState<string>();
  const [token] = useState(() =>
    new URLSearchParams(window.location.hash.slice(1)).get('token')
  );

  // The link opens an account. Do not leave it in the address bar.
  useEffect(() => {
    if (window.location.hash)
      void navigate({ to: '/auth/operator', hash: '', replace: true });
  }, [navigate]);

  const signIn = async (token: string) => {
    setError('');
    const url = address?.trim() || ownConfigUrl();
    if (!(await readServerConfig(url))) {
      if (address) setError('There is no server at this address.');
      else setAddress('');
      return;
    }
    void mutate({
      input: { type: 'server.create', url },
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
            <form
              className="flex flex-col gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                void signIn(token);
              }}
            >
              {address !== undefined && (
                <div className="space-y-2 text-left">
                  <p className="text-sm">
                    The server is not at the address of this page. Enter its
                    address.
                  </p>
                  <Label htmlFor="server-url">Server URL</Label>
                  <Input
                    id="server-url"
                    placeholder="https://example.com/config"
                    value={address}
                    onChange={(event) => setAddress(event.target.value)}
                  />
                </div>
              )}
              <Button type="submit" variant="outline" disabled={isPending}>
                Sign in
              </Button>
            </form>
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
