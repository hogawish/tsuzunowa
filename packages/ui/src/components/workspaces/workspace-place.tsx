import { Globe, Laptop } from 'lucide-react';

import { Button } from '@colanode/ui/components/ui/button';
import {
  DESKTOP_APP_LINK,
  desktopAppElsewhere,
  hasDesktopApp,
  isInDesktopApp,
} from '@colanode/ui/lib/desktop-app';
import { cn } from '@colanode/ui/lib/utils';
import {
  deviceWorkspace,
  serverWorkspace,
} from '@colanode/ui/lib/workspace-names';

export type WorkspacePlace = 'server' | 'device';

interface WorkspacePlaceChoiceProps {
  place: WorkspacePlace;
  onChange: (place: WorkspacePlace) => void;
  /** Told apart by its address when the person can create one there. */
  server: string;
  needsApproval: boolean;
}

/** Says how the two differ, before anything is created. */
export const WorkspacePlaceChoice = ({
  place,
  onChange,
  server,
  needsApproval,
}: WorkspacePlaceChoiceProps) => {
  const options = [
    {
      value: 'server' as const,
      Icon: Globe,
      name: serverWorkspace.one,
      lines: [
        'For people you invite, from any device.',
        needsApproval ? 'An administrator has to approve it.' : server,
      ],
    },
    {
      value: 'device' as const,
      Icon: Laptop,
      name: deviceWorkspace.one,
      lines: [
        'Only you can open it, and only on this device.',
        'If this device breaks, it is lost unless you keep copies.',
      ],
    },
  ];
  return (
    <fieldset className="grid gap-3 sm:grid-cols-2">
      <legend className="sr-only">Where to create it</legend>
      {options.map(({ value, Icon, name, lines }) => (
        <label
          key={value}
          className={cn(
            'cursor-pointer rounded-lg border p-3 text-sm focus-within:ring-2 focus-within:ring-ring',
            place === value && 'border-foreground ring-1 ring-foreground'
          )}
        >
          <input
            type="radio"
            name="workspace-place"
            className="sr-only"
            aria-label={name}
            checked={place === value}
            onChange={() => onChange(value)}
          />
          <span className="flex items-center gap-2 font-semibold">
            <Icon className="size-4" />
            {name}
          </span>
          {lines.map((line) => (
            <span key={line} className="block text-muted-foreground">
              {line}
            </span>
          ))}
        </label>
      ))}
    </fieldset>
  );
};

interface DeviceWorkspaceCreateProps {
  /** Where people get the app, when the server says so. */
  appUrl?: string;
  onCancel?: () => void;
}

/** Leads to the app. A page cannot find out whether it is installed. */
export const DeviceWorkspaceCreate = ({
  appUrl,
  onCancel,
}: DeviceWorkspaceCreateProps) => {
  const canOpen = hasDesktopApp();
  return (
    <div className="space-y-3 text-sm">
      <p>
        {canOpen ? 'You create it in the Tsuzunowa app.' : desktopAppElsewhere}
      </p>
      <div className="flex gap-2">
        {canOpen && (
          <Button asChild>
            <a href={DESKTOP_APP_LINK}>Open the app</a>
          </Button>
        )}
        {onCancel && (
          <Button variant="outline" onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
      {canOpen && appUrl && !isInDesktopApp() && (
        <p className="text-muted-foreground">
          Don’t have the app?{' '}
          <a
            href={appUrl}
            target="_blank"
            rel="noreferrer"
            className="underline"
          >
            Get it
          </a>
        </p>
      )}
    </div>
  );
};
