import { Button } from '@colanode/ui/components/ui/button';
import { useApp } from '@colanode/ui/contexts/app';

export const StartupRetry = () => {
  const { type } = useApp();
  if (type === 'desktop' && window.colanode.restart) {
    return (
      <Button onClick={() => void window.colanode.restart?.()}>
        Restart app
      </Button>
    );
  }
  if (type === 'desktop' || type === 'mobile') {
    return (
      <p className="text-sm text-muted-foreground">
        Quit and reopen the app to try again.
      </p>
    );
  }
  return <Button onClick={() => window.location.reload()}>Reload page</Button>;
};
