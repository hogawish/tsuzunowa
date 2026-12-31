import { Button } from '@colanode/ui/components/ui/button';

/** What a person sees who cannot create a workspace on the server. */
export const WorkspaceRequest = ({
  onCancel,
}: {
  accountId: string;
  onCancel?: () => void;
}) => (
  <div className="space-y-4">
    <p>Contact your server administrator if you need a new workspace.</p>
    {onCancel && (
      <Button variant="outline" onClick={onCancel}>
        Cancel
      </Button>
    )}
  </div>
);
