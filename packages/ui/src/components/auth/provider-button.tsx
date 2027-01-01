import type {
  ProviderPurpose,
  ProviderTicketInput,
  ServerSignInProvider,
} from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import { Spinner } from '@colanode/ui/components/ui/spinner';
import { useProviderSignIn } from '@colanode/ui/hooks/use-provider-sign-in';

/** Opens the sign-in provider, and waits for the person to come back. */
export const ProviderButton = ({
  provider,
  purpose,
  label,
  disabled,
  className,
  before,
  onTicket,
  onProblem,
}: {
  provider: Pick<ServerSignInProvider, 'startUrl' | 'webOrigin'>;
  purpose: ProviderPurpose;
  label: string;
  disabled?: boolean;
  className?: string;
  before?: (challenge: string) => Promise<boolean>;
  onTicket: (ticket: ProviderTicketInput) => void | Promise<unknown>;
  onProblem?: (message: string) => void;
}) => {
  const { start, cancel, isWaiting, error, elsewhere } = useProviderSignIn(
    provider,
    onProblem
  );

  if (elsewhere)
    return (
      <p className="text-sm">
        {label}: open{' '}
        <a className="underline" href={elsewhere}>
          {elsewhere}
        </a>{' '}
        in a browser.
      </p>
    );

  return (
    <div className="space-y-2">
      <Button
        type="button"
        variant="outline"
        className={className}
        disabled={disabled || isWaiting}
        onClick={() => void start(purpose, onTicket, before)}
      >
        {isWaiting && <Spinner className="mr-1 size-4" />}
        {label}
      </Button>
      {isWaiting && (
        <p role="status" className="text-sm text-muted-foreground">
          Continue in the window that opened.{' '}
          <button type="button" className="underline" onClick={cancel}>
            Cancel
          </button>
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
};
