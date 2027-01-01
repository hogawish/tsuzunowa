import { GoogleOAuthProvider, useGoogleLogin } from '@react-oauth/google';
import { useState } from 'react';

import type {
  AccountProof,
  AccountVerification,
  ConfirmedAction,
} from '@colanode/core';
import { ProviderButton } from '@colanode/ui/components/auth/provider-button';
import { Button } from '@colanode/ui/components/ui/button';
import { Input } from '@colanode/ui/components/ui/input';
import { useApp } from '@colanode/ui/contexts/app';
import { useServer } from '@colanode/ui/contexts/server';
import { useMutation } from '@colanode/ui/hooks/use-mutation';

export type Proof = AccountProof;

const GoogleProof = ({
  disabled,
  label,
  onProof,
}: {
  disabled: boolean;
  label: string;
  onProof: (proof: Proof) => void;
}) => {
  const login = useGoogleLogin({
    flow: 'auth-code',
    onSuccess: ({ code }) => onProof({ googleCode: code }),
  });
  return (
    <Button type="button" disabled={disabled} onClick={() => login()}>
      {label} with Google
    </Button>
  );
};

const ProviderProof = ({
  accountId,
  action,
  disabled,
  label,
  onProof,
}: {
  accountId: string;
  action: ConfirmedAction;
  disabled: boolean;
  label: string;
  onProof: (proof: Proof) => void;
}) => {
  const provider = useServer().attributes?.signInProvider;
  const { mutate, isPending } = useMutation();
  const [error, setError] = useState('');
  if (!provider) return null;
  return (
    <div className="space-y-2">
      <ProviderButton
        provider={provider}
        purpose="confirm"
        label={`${label} with ${provider.name}`}
        disabled={disabled || isPending}
        onTicket={(ticket) => {
          setError('');
          return mutate({
            input: {
              type: 'sign-in-provider.confirm',
              accountId,
              action,
              ...ticket,
            },
            onSuccess: onProof,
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

/** Asks somebody who is signed in to prove again who they are. */
export const ProofForm = (props: {
  accountId: string;
  /** What the proof is for. One from the provider fits nothing else. */
  action: ConfirmedAction;
  verification: AccountVerification;
  disabled: boolean;
  label: string;
  onProof: (proof: Proof) => void;
}) => {
  const { verification, disabled, label, onProof } = props;
  if (verification.serverLink)
    return (
      <Button type="button" disabled={disabled} onClick={() => onProof({})}>
        {label}
      </Button>
    );
  if (!verification.provider) return <OwnProofForm {...props} />;
  return (
    <div className="space-y-3">
      <ProviderProof {...props} />
      {(verification.password || verification.google) && (
        <OwnProofForm {...props} />
      )}
    </div>
  );
};

/** With the password or the Google account of this server. */
export const OwnProofForm = ({
  verification,
  disabled,
  label,
  onProof,
}: {
  verification: Pick<AccountVerification, 'password' | 'google'>;
  disabled: boolean;
  label: string;
  onProof: (proof: Proof) => void;
}) => {
  const isWeb = useApp().type === 'web';
  const google = useServer().attributes?.account?.google;
  const [password, setPassword] = useState('');
  if (verification.password)
    return (
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          onProof({ currentPassword: password });
          setPassword('');
        }}
      >
        <label className="space-y-1.5 text-sm">
          <span>Your current password</span>
          <Input
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        </label>
        <Button type="submit" disabled={disabled || !password}>
          {label}
        </Button>
      </form>
    );
  if (verification.google && isWeb && google?.enabled && google.clientId)
    return (
      <GoogleOAuthProvider clientId={google.clientId}>
        <GoogleProof disabled={disabled} label={label} onProof={onProof} />
      </GoogleOAuthProvider>
    );
  return (
    <p role="alert" className="text-sm">
      {verification.google
        ? 'You sign in with Google. Open this page in a browser to confirm that it is you.'
        : 'Set a password for your account first. It is needed to confirm that it is you.'}
    </p>
  );
};
