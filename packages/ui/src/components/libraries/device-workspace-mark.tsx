import { useQuery } from '@tanstack/react-query';
import { Laptop } from 'lucide-react';
import { useState } from 'react';

import { formatDate } from '@colanode/core';
import { LibraryWorkspaceMove } from '@colanode/ui/components/libraries/library-workspace-move';
import { Button } from '@colanode/ui/components/ui/button';
import { Link } from '@colanode/ui/components/ui/link';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@colanode/ui/components/ui/popover';
import { cn } from '@colanode/ui/lib/utils';
import { deviceWorkspace } from '@colanode/ui/lib/workspace-names';

/**
 * The same in every theme of a page, or it would not be a mark. The desktop app
 * lets a person choose it.
 */
const COLOR = 'text-device-mark';

/**
 * At the top of the window while a workspace on this device is open. The label
 * ends above the names of the tabs, and what is below it can still be clicked.
 */
export const DeviceWorkspaceLine = () => (
  <div
    aria-hidden
    className="pointer-events-none fixed inset-x-0 top-0 z-[60] flex h-[3px] justify-center bg-device-mark print:hidden"
  >
    <span className="h-3.5 rounded-b-md bg-inherit px-2.5 text-[10px] leading-[13px] font-semibold text-mark-ink">
      {deviceWorkspace.label}
    </span>
  </div>
);

/** The name of this kind of workspace, as a heading. */
export const DeviceWorkspaces = ({ className }: { className?: string }) => (
  <span
    className={cn('flex items-center gap-1.5 font-semibold', COLOR, className)}
  >
    <Laptop className="size-4" />
    {deviceWorkspace.many}
  </span>
);

/** Goes before the path of a page, and says what it means when asked. */
export const DeviceWorkspaceMark = () => {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        aria-label={deviceWorkspace.one}
        title={deviceWorkspace.one}
        className={cn(
          'flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md hover:bg-accent print:hidden',
          COLOR
        )}
      >
        <Laptop className="size-4" />
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 space-y-2 text-sm">
        <p>Only you can open this workspace, and only on this device.</p>
        <p>To work with others, move it to a server.</p>
        <LibraryWorkspaceMove onLeave={() => setOpen(false)} />
        <Copies onLeave={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  );
};

const Copies = ({ onLeave }: { onLeave: () => void }) => {
  const { data } = useQuery({
    queryKey: ['library', 'copies'],
    queryFn: () => window.colanode.library!.getCopies(),
  });
  const exported = useQuery({
    queryKey: ['library', 'export'],
    queryFn: () => window.colanode.library!.getExportState(),
  }).data?.exportedAt;
  if (!data || exported === undefined) return null;
  const last = [data.copiedAt, exported]
    .filter((at) => at !== null)
    .sort()
    .pop();
  return (
    <>
      <p>
        {data.isOn && 'Copied every day. '}
        {last ? (
          `Last copy: ${formatDate(last)}.`
        ) : (
          <>
            <b>No copies yet.</b> If this device breaks, everything here is
            lost.
          </>
        )}
      </p>
      <Button asChild size="sm" variant="outline">
        <Link from="/workspace/$userId" to="settings" onClick={onLeave}>
          {data.isOn ? 'Copies…' : 'Set up copies…'}
        </Link>
      </Button>
    </>
  );
};
