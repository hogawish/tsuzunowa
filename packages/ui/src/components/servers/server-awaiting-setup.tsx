import { Button } from '@colanode/ui/components/ui/button';
import { Spinner } from '@colanode/ui/components/ui/spinner';

interface ServerAwaitingSetupProps {
  isChecking: boolean;
  onCheck: () => void;
  onLeave: () => void;
}

/** Shown instead of the sign-in screens until the first operator registers. */
export const ServerAwaitingSetup = ({
  isChecking,
  onCheck,
  onLeave,
}: ServerAwaitingSetupProps) => (
  <div className="flex flex-col gap-6 w-full">
    <div className="flex flex-col gap-2 text-center">
      <h1 className="text-2xl font-semibold tracking-tight">
        This server is being set up
      </h1>
      <p className="text-sm text-muted-foreground">
        Nobody can sign in yet. If you are setting it up, open the link in the
        server&apos;s log.
      </p>
    </div>
    <div className="flex flex-col gap-2">
      <Button
        variant="outline"
        className="w-full"
        disabled={isChecking}
        onClick={onCheck}
        type="button"
      >
        {isChecking && <Spinner className="mr-1 size-4" />}
        Check again
      </Button>
      <Button
        variant="link"
        className="w-full text-muted-foreground"
        onClick={onLeave}
        type="button"
      >
        Use another server
      </Button>
    </div>
  </div>
);
