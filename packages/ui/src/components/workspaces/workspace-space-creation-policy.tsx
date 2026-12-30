import { useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { useState } from 'react';

import type { SpaceCreationMutationInput } from '@colanode/client/mutations';
import { buildQueryKey } from '@colanode/client/queries';
import {
  type SpaceCreationMode,
  type SpaceCreationOutput,
  workspaceRoleTexts,
} from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@colanode/ui/components/ui/command';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@colanode/ui/components/ui/popover';
import { Separator } from '@colanode/ui/components/ui/separator';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useMutation } from '@colanode/ui/hooks/use-mutation';
import { useQuery } from '@colanode/ui/hooks/use-query';

const modes: { value: SpaceCreationMode; label: string; detail: string }[] = [
  {
    value: 'members',
    label: 'All members',
    detail: 'Everyone except guests.',
  },
  {
    value: 'selected',
    label: 'Administrators and people you choose',
    detail: 'Owners, admins, and the members you add below.',
  },
  {
    value: 'admins',
    label: 'Administrators only',
    detail: 'Owners and admins.',
  },
];

const serverLimits: Record<SpaceCreationOutput['serverPolicy'], string> = {
  members: '',
  admins:
    'This server lets only owners and admins create spaces. Your choice here cannot allow more people than that.',
  allowlist:
    'This server lets only the people on its own list create spaces. Your choice here cannot allow more people than that.',
};

const muted = 'text-sm text-muted-foreground';

export const WorkspaceSpaceCreationPolicy = () => {
  const { accountId, userId } = useWorkspace();
  const queryClient = useQueryClient();
  const input = { type: 'workspace.space-creation' as const, userId };
  const query = useQuery(input, { retry: false });
  const { mutate, isPending } = useMutation();
  const [message, setMessage] = useState<{ success: boolean; text: string }>();
  const [adding, setAdding] = useState(false);
  const policy = query.data;

  if (query.isError) {
    return (
      <div className="flex items-center gap-3">
        <p role="status">Could not load the Space creation policy.</p>
        <Button
          type="button"
          variant="outline"
          onClick={() => void query.refetch()}
        >
          Try again
        </Button>
      </div>
    );
  }
  if (!policy) return null;

  const save = (change: SpaceCreationMutationInput['change'], text: string) => {
    setMessage(undefined);
    mutate({
      input: { type: 'workspace.space-creation.set', userId, change },
      onSuccess(output) {
        queryClient.setQueryData([buildQueryKey(input)], output);
        void queryClient.invalidateQueries({
          queryKey: [
            buildQueryKey({ type: 'creation.capability', accountId, userId }),
          ],
        });
        setMessage({ success: true, text });
      },
      onError(error) {
        void query.refetch();
        setMessage({ success: false, text: error.message });
      },
    });
  };

  return (
    <section
      className="space-y-3"
      aria-labelledby="workspace-space-creation-title"
    >
      <h2
        id="workspace-space-creation-title"
        className="text-2xl font-semibold tracking-tight"
      >
        Space creation
      </h2>
      <Separator />
      <fieldset className="space-y-2" disabled={isPending}>
        <legend className="mb-2 text-sm">
          Who can create spaces in this workspace
        </legend>
        {modes.map(({ value, label, detail }) => (
          <label key={value} className="flex items-start gap-2 text-sm">
            <input
              type="radio"
              className="mt-1"
              name="space-creation-mode"
              checked={policy.mode === value}
              onChange={() => save({ mode: value }, 'Space creation saved.')}
            />
            <span>
              {label}
              <span className="block text-muted-foreground">{detail}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {policy.serverPolicy !== 'members' && (
        <p className="text-sm">{serverLimits[policy.serverPolicy]}</p>
      )}
      {policy.mode === 'selected' && (
        <div className="space-y-2">
          <h3 className="text-sm font-semibold">People you chose</h3>
          {policy.people.length === 0 && (
            <p className={muted}>
              Nobody yet. Only owners and admins can create spaces.
            </p>
          )}
          <ul className="divide-y">
            {policy.people.map((person) => (
              <li
                key={person.userId}
                className="flex items-center justify-between gap-3 py-2"
              >
                <div className="min-w-0 text-sm">
                  <p className="break-words">{person.name}</p>
                  <p className="break-words text-xs text-muted-foreground">
                    {person.email}
                  </p>
                  {person.suspended && (
                    <p className="text-xs">
                      Suspended. This permission applies again when the account
                      is resumed.
                    </p>
                  )}
                  {person.blockedByServer && (
                    <p className="text-xs">
                      Cannot create spaces yet, because this server does not
                      allow it.
                    </p>
                  )}
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  aria-label={`Remove ${person.name}`}
                  disabled={isPending}
                  onClick={() =>
                    save(
                      { personId: person.userId, allowed: false },
                      `${person.name} can no longer create spaces.`
                    )
                  }
                >
                  Remove
                </Button>
              </li>
            ))}
          </ul>
          <Popover open={adding} onOpenChange={setAdding}>
            <PopoverTrigger asChild>
              <Button type="button" variant="outline" disabled={isPending}>
                <Plus className="size-4" />
                Add a person
              </Button>
            </PopoverTrigger>
            <PopoverContent className="w-80 p-0" align="start">
              <Command>
                <CommandInput placeholder="Search by name or email" />
                <CommandList>
                  <CommandEmpty>No member to add.</CommandEmpty>
                  <CommandGroup>
                    {policy.candidates.map((person) => (
                      <CommandItem
                        key={person.userId}
                        value={person.userId}
                        keywords={[person.name, person.email]}
                        onSelect={() => {
                          setAdding(false);
                          save(
                            { personId: person.userId, allowed: true },
                            `${person.name} was added.`
                          );
                        }}
                      >
                        <div className="min-w-0">
                          <p className="truncate">{person.name}</p>
                          <p className="truncate text-xs text-muted-foreground">
                            {person.email}
                          </p>
                        </div>
                      </CommandItem>
                    ))}
                  </CommandGroup>
                </CommandList>
              </Command>
            </PopoverContent>
          </Popover>
          <p className={muted}>
            Only people with the {workspaceRoleTexts.collaborator.name} role can
            be added. They lose this permission when their role changes.
          </p>
        </div>
      )}
      {message && (
        <p role={message.success ? 'status' : 'alert'} className="text-sm">
          {message.text}
        </p>
      )}
    </section>
  );
};
