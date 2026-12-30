import { useNavigate } from '@tanstack/react-router';
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';

import { Server } from '@colanode/client/types';
import { AuthFrame } from '@colanode/ui/components/auth/auth-frame';
import { RegisterForm } from '@colanode/ui/components/auth/email-register-form';
import { Button } from '@colanode/ui/components/ui/button';
import { Input } from '@colanode/ui/components/ui/input';
import { Label } from '@colanode/ui/components/ui/label';
import { Spinner } from '@colanode/ui/components/ui/spinner';
import { useMutation } from '@colanode/ui/hooks/use-mutation';
import { ownConfigUrl, readServerConfig } from '@colanode/ui/lib/server-config';

type SetupState =
  | { type: 'looking' }
  | { type: 'address' }
  | { type: 'finished' }
  | { type: 'register'; server: Server };

const titles = {
  looking: ['Set up this server', 'Looking for the server'],
  address: [
    'Set up this server',
    'The server is not at the address of this page. Enter its address.',
  ],
  finished: [
    'This server is already set up',
    'The link works only once. Sign in instead.',
  ],
  register: [
    'Set up this server',
    'The account you create here will manage this server.',
  ],
} as const;

/** The first operator registers here, with the link from the server's log. */
export const ServerSetup = () => {
  const navigate = useNavigate();
  const { mutate, isPending } = useMutation();
  const [token] = useState(() =>
    new URLSearchParams(window.location.hash.slice(1)).get('token')
  );
  const [state, setState] = useState<SetupState>({ type: 'looking' });
  const [url, setUrl] = useState('');

  // The link is a key to the server. Do not leave it in the address bar.
  useEffect(() => {
    if (window.location.hash)
      void navigate({ to: '/setup', hash: '', replace: true });
  }, [navigate]);

  const connect = useCallback(
    async (address: string, typed: boolean) => {
      setState({ type: 'looking' });
      const config = await readServerConfig(address);
      if (!config) {
        if (typed) toast.error('There is no server at this address.');
        setState({ type: 'address' });
        return;
      }
      if (!config.awaitingSetup) {
        setState({ type: 'finished' });
        return;
      }
      await mutate({
        input: { type: 'server.create', url: address },
        onSuccess: ({ server }) => setState({ type: 'register', server }),
        onError(error) {
          toast.error(error.message);
          setState({ type: 'address' });
        },
      });
    },
    [mutate]
  );

  useEffect(() => {
    if (token) void connect(ownConfigUrl(), false);
  }, [token, connect]);

  const register = (
    server: Server,
    values: { name: string; email: string; password: string }
  ) => {
    if (isPending || !token) return;
    void mutate({
      input: {
        type: 'email.register',
        name: values.name,
        email: values.email,
        password: values.password,
        server: server.domain,
        setupToken: token,
      },
      onSuccess(output) {
        if (output.type !== 'success') return;
        const workspace = output.workspaces[0];
        if (workspace)
          void navigate({
            to: '/workspace/$userId',
            params: { userId: workspace.user.id },
          });
        else void navigate({ to: '/create' });
      },
      onError: (error) => toast.error(error.message),
    });
  };

  const [title, description] = token
    ? titles[state.type]
    : [
        'This link is incomplete',
        "Copy the whole link from the server's log, including the part after #.",
      ];

  return (
    <div className="flex min-h-screen w-full flex-col">
      <AuthFrame>
        <div className="flex flex-col gap-6 w-full">
          <div className="flex flex-col gap-2 text-center">
            <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
            <p className="text-sm text-muted-foreground">{description}</p>
          </div>
          {token && state.type === 'looking' && (
            <Spinner className="mx-auto size-6" />
          )}
          {state.type === 'address' && (
            <form
              className="flex flex-col gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                void connect(url.trim(), true);
              }}
            >
              <div className="space-y-2">
                <Label htmlFor="server-url">Server URL</Label>
                <Input
                  id="server-url"
                  placeholder="https://example.com/config"
                  value={url}
                  onChange={(event) => setUrl(event.target.value)}
                />
              </div>
              <Button type="submit" variant="outline" disabled={!url.trim()}>
                Continue
              </Button>
            </form>
          )}
          {state.type === 'finished' && (
            <Button
              type="button"
              variant="outline"
              onClick={() => void navigate({ to: '/auth/login' })}
            >
              Go to login
            </Button>
          )}
          {state.type === 'register' && (
            <RegisterForm
              isPending={isPending}
              onSubmit={(values) => register(state.server, values)}
            />
          )}
        </div>
      </AuthFrame>
    </div>
  );
};
