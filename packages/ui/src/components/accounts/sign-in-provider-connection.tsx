import { useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';

import {
  type AccountProof,
  DEFAULT_SIGN_IN_AGAIN_DAYS,
  type SignInProviderOverview,
  type SignInProviderSettings,
  signInProviderSettingsSchema,
} from '@colanode/core';
import { ProofForm } from '@colanode/ui/components/accounts/proof-form';
import { ProviderButton } from '@colanode/ui/components/auth/provider-button';
import { Button } from '@colanode/ui/components/ui/button';
import { Input } from '@colanode/ui/components/ui/input';
import { useMutation } from '@colanode/ui/hooks/use-mutation';

const muted = 'text-sm text-muted-foreground';
const selectClass = 'block rounded border bg-background p-2 text-sm';

const words = (text: string) => text.split(/[\s,]+/).filter(Boolean);

const TextField = ({
  label,
  hint,
  ...input
}: { label: string; hint?: string } & React.ComponentProps<typeof Input>) => {
  const id = useId();
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="text-sm">
        {label}
      </label>
      <Input
        id={id}
        autoComplete="off"
        aria-describedby={hint && `${id}-hint`}
        {...input}
      />
      {hint && (
        <p id={`${id}-hint`} className="text-xs text-muted-foreground">
          {hint}
        </p>
      )}
    </div>
  );
};

const markToText = (mark: SignInProviderSettings['twoStepMark']) => ({
  claim: mark?.claim ?? '',
  values: mark?.values.join(' ') ?? '',
  request: mark?.request ?? '',
});

/** How to reach the provider. It is used once the operator got in with it. */
export const SignInProviderConnection = ({
  accountId,
  overview,
  onDone,
  onCancel,
}: {
  accountId: string;
  overview: SignInProviderOverview;
  onDone: () => void;
  onCancel: () => void;
}) => {
  const { active } = overview;
  const client = useQueryClient();
  const { mutate, isPending } = useMutation();
  const [name, setName] = useState(active?.name ?? '');
  const [issuer, setIssuer] = useState(active?.issuer ?? '');
  const [clientId, setClientId] = useState(active?.clientId ?? '');
  const [clientSecret, setClientSecret] = useState('');
  const [domains, setDomains] = useState(active?.emailDomains.join(' ') ?? '');
  const [emailTrust, setEmailTrust] = useState(
    active?.emailTrust ?? 'verified-claim'
  );
  const [confirmation, setConfirmation] = useState(
    active?.confirmation ?? 'fresh-sign-in'
  );
  const [mark, setMark] = useState(markToText(active?.twoStepMark ?? null));
  const [ready, setReady] = useState<SignInProviderSettings>();
  const [proof, setProof] = useState<AccountProof>();
  const [error, setError] = useState('');

  const keepsSecret =
    active?.issuer === issuer.trim() && active.clientId === clientId.trim();

  const review = () => {
    setError('');
    const settings = signInProviderSettingsSchema.safeParse({
      name,
      issuer: issuer.trim(),
      clientId,
      emailDomains: words(domains),
      emailTrust,
      confirmation,
      twoStepMark: mark.claim
        ? {
            claim: mark.claim,
            values: words(mark.values),
            request: mark.request.trim() || null,
          }
        : null,
      required: active?.required ?? 'optional',
      signInAgainAfterDays: active
        ? active.signInAgainAfterDays
        : DEFAULT_SIGN_IN_AGAIN_DAYS,
    });
    if (!settings.success) {
      const issue = settings.error.issues[0];
      setError(
        {
          name: 'Enter a name of up to 60 characters.',
          issuer: 'Enter the issuer address, starting with https://.',
          clientId: 'Enter the client ID.',
          emailDomains: 'Enter domains such as example.com.',
          twoStepMark: 'Enter the values that show a second step.',
        }[String(issue?.path[0])] ?? 'Check what you entered.'
      );
      return;
    }
    if (!clientSecret && !keepsSecret) {
      setError('Enter the client secret.');
      return;
    }
    setReady(settings.data);
  };

  const change = async (
    input: Parameters<typeof mutate>[0]['input'] & {
      type: 'sign-in-provider.change';
    }
  ) => {
    let saved = false;
    setError('');
    await mutate({
      input,
      onSuccess: () => {
        saved = true;
      },
      onError: ({ message }) => setError(message),
    });
    return saved;
  };

  if (ready)
    return (
      <div className="space-y-3 rounded-md border p-3 text-sm">
        <p className="font-medium">
          {active ? 'Save this connection?' : `Connect ${ready.name}?`}
        </p>
        <p>
          First confirm that it is you. Then sign in with {ready.name} once.
          Nothing changes for anybody until that works.
        </p>
        {ready.emailTrust === 'administrator-managed' && (
          <p role="alert" className="font-medium">
            Go on only if nobody can change their own email address at{' '}
            {ready.name}. Otherwise they could create an account with the
            address of somebody else.
          </p>
        )}
        {proof ? (
          <ProviderButton
            provider={overview}
            purpose="activate"
            label={`Sign in with ${ready.name}`}
            disabled={isPending}
            before={async (challenge) => {
              const saved = await change({
                type: 'sign-in-provider.change',
                accountId,
                change: {
                  action: 'draft',
                  settings: ready,
                  clientSecret: clientSecret || undefined,
                  expectedVersion: overview.version,
                  challenge,
                  ...proof,
                },
              });
              if (!saved) setProof(undefined);
              return saved;
            }}
            // The proof has been used by now. Ask for another.
            onProblem={(message) => {
              setProof(undefined);
              setError(message);
            }}
            onTicket={async (ticket) => {
              const saved = await change({
                type: 'sign-in-provider.change',
                accountId,
                change: { action: 'activate', ...ticket },
              });
              if (!saved) {
                setProof(undefined);
                return;
              }
              void client.invalidateQueries();
              onDone();
            }}
          />
        ) : (
          <ProofForm
            accountId={accountId}
            action="sign-in-provider"
            verification={overview.verification}
            disabled={isPending}
            label="Confirm"
            onProof={setProof}
          />
        )}
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
        <Button
          variant="outline"
          disabled={isPending}
          onClick={() => {
            setReady(undefined);
            setProof(undefined);
            setError('');
          }}
        >
          Back
        </Button>
      </div>
    );

  return (
    <form
      className="max-w-xl space-y-4 rounded-md border p-3"
      onSubmit={(event) => {
        event.preventDefault();
        review();
      }}
    >
      <div className="space-y-1.5 text-sm">
        <p>Register this address at your provider as the redirect URI:</p>
        <code className="block break-all rounded bg-muted p-2">
          {overview.callbackUrl}
        </code>
      </div>
      <TextField
        label="Name on the sign-in button"
        placeholder="Your organization"
        value={name}
        onChange={(event) => setName(event.target.value)}
      />
      <TextField
        label="Issuer"
        placeholder="https://"
        hint="OpenID Connect. The address before /.well-known/openid-configuration."
        value={issuer}
        onChange={(event) => setIssuer(event.target.value)}
      />
      <TextField
        label="Client ID"
        value={clientId}
        onChange={(event) => setClientId(event.target.value)}
      />
      <TextField
        label="Client secret"
        type="password"
        autoComplete="new-password"
        hint={
          keepsSecret ? 'Leave this empty to keep the current one.' : undefined
        }
        value={clientSecret}
        onChange={(event) => setClientSecret(event.target.value)}
      />
      <TextField
        label="Email domains of your organization"
        placeholder="example.com"
        value={domains}
        onChange={(event) => setDomains(event.target.value)}
      />
      <details className="text-sm">
        <summary className="cursor-pointer">More settings</summary>
        <div className="mt-3 space-y-4">
          <label className="block space-y-1.5">
            <span>Email addresses from the provider</span>
            <select
              className={selectClass}
              value={emailTrust}
              onChange={(event) =>
                setEmailTrust(event.target.value as typeof emailTrust)
              }
            >
              <option value="verified-claim">
                Count when the provider says it checked them
              </option>
              <option value="administrator-managed">
                Are set by our administrators; people cannot change their own
              </option>
            </select>
          </label>
          <label className="block space-y-1.5">
            <span>Before an important change</span>
            <select
              className={selectClass}
              value={confirmation}
              onChange={(event) =>
                setConfirmation(event.target.value as typeof confirmation)
              }
            >
              <option value="fresh-sign-in">Ask for a new sign-in</option>
              <option value="same-person">
                Accept a sign-in that is still open at the provider
              </option>
            </select>
          </label>
          <label className="block space-y-1.5">
            <span>Turn away people who signed in without a second step</span>
            <select
              className={selectClass}
              value={mark.claim}
              onChange={(event) =>
                setMark({ ...mark, claim: event.target.value })
              }
            >
              <option value="">Leave this to the provider</option>
              <option value="amr">Look at amr</option>
              <option value="acr">Look at acr</option>
            </select>
          </label>
          {mark.claim && (
            <>
              <TextField
                label="One of these values shows a second step"
                placeholder={mark.claim === 'amr' ? 'mfa' : undefined}
                value={mark.values}
                onChange={(event) =>
                  setMark({ ...mark, values: event.target.value })
                }
              />
              <TextField
                label="Ask the provider for it with acr_values (optional)"
                value={mark.request}
                onChange={(event) =>
                  setMark({ ...mark, request: event.target.value })
                }
              />
            </>
          )}
        </div>
      </details>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button type="submit" variant="outline">
          Continue
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
      <p className={muted}>
        If the provider cannot be reached one day, an operator with access to
        the server itself can still get in with a command there.
      </p>
    </form>
  );
};
