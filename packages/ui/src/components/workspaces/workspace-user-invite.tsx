import { type FormEvent, useState } from 'react';

import { InviteePicker } from '@colanode/ui/components/collaborators/invitee-picker';
import { Button } from '@colanode/ui/components/ui/button';
import { Spinner } from '@colanode/ui/components/ui/spinner';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useMutation } from '@colanode/ui/hooks/use-mutation';
import {
  type Invitee,
  isSameEmail,
  readInvitees,
  readRemainingText,
} from '@colanode/ui/lib/invitees';

export const WorkspaceUserInvite = () => {
  const workspace = useWorkspace();
  const { mutate, isPending } = useMutation();

  const [people, setPeople] = useState<Invitee[]>([]);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const invitees = readInvitees(people, text);

  const invite = (event: FormEvent) => {
    event.preventDefault();
    if (isPending || !invitees.length) return;

    setError('');
    mutate({
      input: {
        type: 'users.create',
        users: invitees.map(({ email }) => ({ email, role: 'collaborator' })),
        userId: workspace.userId,
      },
      onSuccess(output) {
        setPeople(
          invitees.filter((person) =>
            output.errors.some(({ email }) => isSameEmail(email, person.email))
          )
        );
        setText(readRemainingText);
        setError(
          output.errors
            .map(({ email, error }) => `${email}: ${error}`)
            .join('\n')
        );
      },
      onError(cause) {
        setError(cause.message);
      },
    });
  };

  return (
    <form className="flex flex-col space-y-2" onSubmit={invite}>
      <p className="text-sm text-muted-foreground">
        Search by name or email, or write the email addresses of the people you
        want to invite
      </p>
      <div className="flex flex-row items-start gap-1">
        <InviteePicker
          target={{ type: 'workspace' }}
          value={people}
          onChange={setPeople}
          text={text}
          onTextChange={setText}
          disabled={isPending}
        />
        <Button
          type="submit"
          variant="outline"
          className="w-32"
          disabled={isPending || !invitees.length}
        >
          {isPending && <Spinner className="mr-1" />}
          Invite
        </Button>
      </div>
      {error && (
        <p
          role="alert"
          className="whitespace-pre-line text-sm text-destructive"
        >
          {error}
        </p>
      )}
    </form>
  );
};
