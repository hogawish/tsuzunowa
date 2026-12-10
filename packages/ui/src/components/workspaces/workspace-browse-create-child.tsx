import { useMutation } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useId, useState } from 'react';

import { MutationError, MutationErrorCode } from '@colanode/client/mutations';
import { generateId, IdType } from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@colanode/ui/components/ui/dialog';
import { Input } from '@colanode/ui/components/ui/input';

type ChildKind = 'page' | 'record';

type CreationRequest = {
  kind: ChildKind;
  nodeId: string;
  name: string;
};

const wasRejected = (error: Error) =>
  error instanceof MutationError &&
  [
    MutationErrorCode.NodeNotFound,
    MutationErrorCode.WorkspaceNotFound,
    MutationErrorCode.NodeCreateConflict,
  ].includes(error.code);

export const WorkspaceBrowseCreateChild = ({
  userId,
  parentId,
  parentName,
  kind,
  online,
  checking,
}: {
  userId: string;
  parentId: string;
  parentName?: string;
  kind?: ChildKind;
  online: boolean;
  checking: boolean;
}) => {
  const nameId = useId();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [intent, setIntent] = useState<CreationRequest>();
  const [discarding, setDiscarding] = useState(false);
  const label = (intent?.kind ?? kind) === 'record' ? 'New record' : 'New page';
  const available =
    online && !checking && !!kind && (!intent || intent.kind === kind);
  const creation = useMutation({
    networkMode: 'always',
    mutationFn: async (request: CreationRequest) => {
      const result = await window.colanode.executeMutation({
        type: 'workspace.browse.create',
        userId,
        parentId,
        ...request,
      });
      if (!result.success) {
        throw new MutationError(result.error.code, result.error.message);
      }
      return result.output.nodeId;
    },
  });

  if (!kind && !intent && !open) return null;

  const clearRequest = () => {
    setIntent(undefined);
    setName('');
    setDiscarding(false);
    creation.reset();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (creation.isPending) return;
        if (!next) {
          if (!intent) clearRequest();
          setDiscarding(false);
        }
        setOpen(next);
      }}
    >
      {(kind || intent) && (
        <DialogTrigger asChild>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!available && !intent}
          >
            {intent ? 'Resume creation' : label}
          </Button>
        </DialogTrigger>
      )}
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{label}</DialogTitle>
          <DialogDescription>
            {parentName
              ? `Create an item in ${parentName}.`
              : 'Creation requires access to the parent item.'}
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (
              creation.isPending ||
              !available ||
              !kind ||
              !name.trim() ||
              discarding
            )
              return;
            const retrying = intent !== undefined;
            const request = intent ?? {
              kind,
              nodeId: generateId(kind === 'page' ? IdType.Page : IdType.Record),
              name: name.trim(),
            };
            setIntent(request);
            creation.mutate(request, {
              onError: (error) => {
                // This response can settle a fresh request. A rejected retry
                // does not establish the outcome of an earlier lost response.
                if (!retrying && wasRejected(error)) setIntent(undefined);
              },
              onSuccess: (nodeId) => {
                clearRequest();
                setOpen(false);
                void navigate({
                  to: '/workspace/$userId/$nodeId',
                  params: { userId, nodeId },
                });
              },
            });
          }}
        >
          <label className="text-sm font-medium" htmlFor={nameId}>
            Name
          </label>
          <Input
            id={nameId}
            value={intent?.name ?? name}
            onChange={(event) => {
              setName(event.target.value);
              creation.reset();
            }}
            maxLength={256}
            readOnly={intent !== undefined}
            required
          />
          {!online && <p role="status">Reconnect to continue creation.</p>}
          {online && checking && <p role="status">Checking creation access…</p>}
          {online && !checking && !available && (
            <p role="status">Creation access is unavailable.</p>
          )}
          {intent && !creation.isPending && (
            <p role="status">
              The item may already have been saved. Retry the same request to
              check without creating a duplicate.
            </p>
          )}
          {creation.isError && <p role="alert">{creation.error.message}</p>}
          {discarding && (
            <p role="status">
              Discarding this request keeps any item that was already saved.
              Check the parent before creating it again.
            </p>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            {discarding ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setDiscarding(false)}
                >
                  Keep request
                </Button>
                <Button type="button" variant="outline" onClick={clearRequest}>
                  Discard request
                </Button>
              </>
            ) : (
              <>
                {intent && !creation.isPending && (
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() => setDiscarding(true)}
                  >
                    Discard retry…
                  </Button>
                )}
                <Button
                  type="button"
                  variant="outline"
                  disabled={creation.isPending}
                  onClick={() => {
                    if (!intent) clearRequest();
                    setOpen(false);
                  }}
                >
                  Close
                </Button>
                <Button
                  type="submit"
                  disabled={!available || creation.isPending || !name.trim()}
                >
                  {creation.isPending
                    ? 'Creating…'
                    : intent
                      ? 'Retry creation'
                      : 'Create'}
                </Button>
              </>
            )}
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
