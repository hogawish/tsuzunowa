// Added in the Tsuzunowa fork.
import { type GroupRole, shareRoleNames } from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';

/** For people who can see the space already: how far a page share reaches. */
export const EverythingBelowAccess = ({
  name,
  pageName,
  role,
  enabled,
  disabled,
  save,
}: {
  name: string;
  pageName?: string;
  role: GroupRole;
  enabled: boolean;
  disabled: boolean;
  save: (enabled: boolean) => void;
}) => (
  <div className="min-w-0 space-y-1 text-xs">
    <div className="flex flex-wrap items-center justify-between gap-x-2">
      <span role="status">Everything below · {enabled ? 'On' : 'Off'}</span>
      <Button
        type="button"
        size="sm"
        variant="link"
        aria-label={`Turn ${enabled ? 'off' : 'on'} everything below for ${name}`}
        disabled={disabled}
        onClick={() => save(!enabled)}
      >
        {enabled ? 'Turn off' : 'Turn on'}
      </Button>
    </div>
    {!enabled && (
      <p className="text-muted-foreground">
        {pageName
          ? `Give ${name} “${shareRoleNames[role]}” on everything below “${pageName}”, including what is added later.`
          : `Turn on to give “${shareRoleNames[role]}” on folders, databases and rows below this page too, including what is added later.`}
      </p>
    )}
  </div>
);
