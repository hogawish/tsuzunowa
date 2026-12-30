import { Button } from '@colanode/ui/components/ui/button';

export const ForeignEditsNotice = ({ onResume }: { onResume: () => void }) => (
  <div
    role="alert"
    className="mb-4 flex flex-wrap items-center gap-3 rounded-md border p-3 text-sm"
  >
    <p className="min-w-0 flex-1 basis-64">
      Something in this browser, probably an extension, keeps changing the text
      of this page. Editing is paused so that its changes are not saved. What
      you wrote is kept.
    </p>
    <Button size="sm" onClick={onResume}>
      Continue editing
    </Button>
  </div>
);
