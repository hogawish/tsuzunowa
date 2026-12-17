import { useId, useState } from 'react';

import { accountPasswordChangeInputSchema } from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import { Field, FieldLabel } from '@colanode/ui/components/ui/field';
import { Input } from '@colanode/ui/components/ui/input';
import { Separator } from '@colanode/ui/components/ui/separator';
import { useMutation } from '@colanode/ui/hooks/use-mutation';

export const AccountPasswordChange = ({ accountId }: { accountId: string }) => {
  const id = useId();
  const { mutate, isPending } = useMutation();
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);

  return (
    <section className="space-y-4" aria-labelledby={id}>
      <h2 className="text-2xl font-semibold tracking-tight" id={id}>
        Password
      </h2>
      <Separator />
      <p className="max-w-sm text-sm text-muted-foreground">
        You will stay signed in here. Other devices will need to sign in again.
        Any edits waiting to sync will stay on those devices.
      </p>
      <form
        className="max-w-sm space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (isPending) return;

          const form = event.currentTarget;
          const data = new FormData(form);
          const input = accountPasswordChangeInputSchema.safeParse({
            currentPassword: data.get('currentPassword'),
            newPassword: data.get('newPassword'),
          });
          setError('');
          setSaved(false);

          if (!input.success) {
            setError(input.error.issues[0]?.message ?? 'Check your passwords.');
            return;
          }
          if (input.data.newPassword !== data.get('confirmPassword')) {
            setError('The new passwords do not match.');
            return;
          }

          void mutate({
            input: {
              type: 'account.password.change',
              accountId,
              ...input.data,
            },
            onSuccess() {
              form.reset();
              setSaved(true);
            },
            onError(error) {
              setError(error.message);
            },
          });
        }}
      >
        <fieldset className="space-y-3" disabled={isPending}>
          <Field>
            <FieldLabel htmlFor={`${id}-current`}>Current password</FieldLabel>
            <Input
              id={`${id}-current`}
              name="currentPassword"
              type="password"
              autoComplete="current-password"
              required
            />
          </Field>
          <Field>
            <FieldLabel htmlFor={`${id}-new`}>New password</FieldLabel>
            <Input
              id={`${id}-new`}
              name="newPassword"
              type="password"
              autoComplete="new-password"
              required
            />
          </Field>
          <Field>
            <FieldLabel htmlFor={`${id}-confirm`}>
              Confirm new password
            </FieldLabel>
            <Input
              id={`${id}-confirm`}
              name="confirmPassword"
              type="password"
              autoComplete="new-password"
              required
            />
          </Field>
          <Button type="submit" variant="outline">
            {isPending ? 'Changing password…' : 'Change password'}
          </Button>
        </fieldset>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        {saved && (
          <p role="status" className="text-sm">
            Password changed. Other devices have been signed out.
          </p>
        )}
      </form>
    </section>
  );
};
