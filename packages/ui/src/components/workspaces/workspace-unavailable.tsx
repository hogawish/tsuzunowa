import { useNavigate } from '@tanstack/react-router';

import { Button } from '@colanode/ui/components/ui/button';

export const WorkspaceUnavailable = ({
  all = false,
  canContinue = false,
}: {
  all?: boolean;
  canContinue?: boolean;
}) => {
  const navigate = useNavigate();
  return (
    <div className="flex h-full flex-col items-center justify-center gap-4 p-6 text-center">
      <h1 className="text-2xl font-semibold">
        {all
          ? 'Could not open your workspaces'
          : 'Could not open this workspace'}
      </h1>
      <p role="alert" className="max-w-md text-sm text-muted-foreground">
        Your saved workspace data is still on this device. Reload to try opening
        it again.
      </p>
      <Button onClick={() => window.location.reload()}>Try again</Button>
      <Button
        variant="outline"
        onClick={() =>
          void navigate({
            to: all ? (canContinue ? '/create' : '/auth/login') : '/',
            replace: true,
          })
        }
      >
        {all
          ? canContinue
            ? 'Continue to workspace setup'
            : 'Sign in'
          : 'Go back home'}
      </Button>
    </div>
  );
};
