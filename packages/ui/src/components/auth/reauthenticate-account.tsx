import { useId, useState } from 'react';

import { RemoveDeviceData } from '@colanode/ui/components/auth/remove-device-data';
import { Button } from '@colanode/ui/components/ui/button';
import { Field, FieldLabel } from '@colanode/ui/components/ui/field';
import { Input } from '@colanode/ui/components/ui/input';
import { useMutation } from '@colanode/ui/hooks/use-mutation';

export const ReauthenticateAccount = ({
  accountId,
  email,
  server,
}: {
  accountId: string;
  email: string;
  server: string;
}) => {
  const id = useId();
  const { mutate, isPending } = useMutation();
  const [error, setError] = useState('');

  return (
    <main className="grid min-h-full place-items-center px-6 py-12">
      <section className="w-full max-w-sm space-y-4" aria-labelledby={id}>
        <h1 id={id} className="text-2xl font-semibold">
          Sign in again
        </h1>
        <p className="text-sm text-muted-foreground">
          Your session expired. Edits waiting to sync stay on this device. Sign
          in with the same account to resume.
        </p>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (isPending) return;
            const password = new FormData(event.currentTarget).get('password');
            if (typeof password !== 'string') return;
            setError('');
            void mutate({
              input: {
                type: 'email.login',
                accountId,
                server,
                email,
                password,
              },
              onError(error) {
                setError(error.message);
              },
            });
          }}
        >
          <Field>
            <FieldLabel htmlFor={`${id}-email`}>Email</FieldLabel>
            <Input
              id={`${id}-email`}
              value={email}
              autoComplete="username"
              readOnly
            />
          </Field>
          <Field>
            <FieldLabel htmlFor={`${id}-password`}>Password</FieldLabel>
            <Input
              id={`${id}-password`}
              name="password"
              type="password"
              autoComplete="current-password"
              required
            />
          </Field>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <Button type="submit" disabled={isPending}>
            {isPending ? 'Signing in…' : 'Sign in'}
          </Button>
        </form>
        <RemoveDeviceData accountId={accountId} email={email} />
      </section>
    </main>
  );
};
