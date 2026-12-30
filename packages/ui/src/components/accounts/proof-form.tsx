import { GoogleOAuthProvider, useGoogleLogin } from '@react-oauth/google';
import { useState } from 'react';

import { Button } from '@colanode/ui/components/ui/button';
import { Input } from '@colanode/ui/components/ui/input';
import { useApp } from '@colanode/ui/contexts/app';
import { useServer } from '@colanode/ui/contexts/server';

export type Proof = { currentPassword?: string; googleCode?: string };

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

/** Asks somebody who is signed in to prove again who they are. */
export const ProofForm = ({
  verification,
  disabled,
  label,
  onProof,
}: {
  verification: { password: boolean; google: boolean };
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
