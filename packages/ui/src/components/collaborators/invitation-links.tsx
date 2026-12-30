import { Copy } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@colanode/ui/components/ui/button';
import { Input } from '@colanode/ui/components/ui/input';
import type { InviteLink } from '@colanode/ui/lib/invitees';

export const InvitationLinks = ({ links }: { links: InviteLink[] }) => {
  if (!links.length) return null;

  const copy = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      toast.success('Invitation link copied');
    } catch {
      toast.error('Could not copy the link.');
    }
  };

  return (
    <div className="space-y-2 rounded-md border p-3">
      <p className="text-sm">
        Send each person their own invitation link. It works only for that email
        address and expires in 7 days.
      </p>
      {links.map(({ email, url }) => (
        <div key={email} className="space-y-1">
          <p className="truncate text-xs text-muted-foreground">{email}</p>
          <div className="flex gap-2">
            <Input
              readOnly
              aria-label={`Invitation link for ${email}`}
              value={url}
              onFocus={(event) => event.target.select()}
            />
            <Button
              type="button"
              variant="outline"
              aria-label={`Copy invitation link for ${email}`}
              onClick={() => void copy(url)}
            >
              <Copy className="size-4" /> Copy
            </Button>
          </div>
        </div>
      ))}
    </div>
  );
};
