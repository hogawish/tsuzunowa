// Added in the Tsuzunowa fork.
import { type GroupRole, shareRoleNames } from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

/** What somebody who cannot see the space is about to be given. */
const OutsideReach = ({
  pageId,
  name,
  role,
}: {
  pageId: string;
  name: string;
  role: GroupRole;
}) => {
  const page = useWorkspace().collections.nodes.get(pageId);
  const pageName = page?.type === 'page' ? `“${page.name}”` : 'this page';
  return (
    <p className="text-muted-foreground">
      {`Let ${name} view everything below ${pageName}, including what is added later.`}
      {role === 'editor' &&
        ` With “${shareRoleNames[role]}” they can change the text of pages and the titles and values of rows, but not add or delete them.`}
    </p>
  );
};

/** How far a page share reaches, for one person or group. */
export const EverythingBelowAccess = ({
  name,
  outsidePageId,
  role,
  enabled,
  disabled,
  save,
}: {
  name: string;
  /** The page, for somebody who cannot see the space that it is in. */
  outsidePageId?: string;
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
    {!enabled &&
      (outsidePageId ? (
        <OutsideReach pageId={outsidePageId} name={name} role={role} />
      ) : (
        <p className="text-muted-foreground">
          {`Turn on to give “${shareRoleNames[role]}” on folders, databases and rows below this page too, including what is added later.`}
        </p>
      ))}
  </div>
);
