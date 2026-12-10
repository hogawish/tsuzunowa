import { useMutation } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useId, useRef, useState } from 'react';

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

export const WorkspaceBrowseCreateChild = ({
  userId,
  parentId,
  parentName,
  kind,
  available,
}: {
  userId: string;
  parentId: string;
  parentName: string;
  kind: 'page' | 'record';
  available: boolean;
}) => {
  const nameId = useId();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const intent = useRef<{ nodeId: string; name: string } | undefined>(
    undefined
  );
  const label = kind === 'page' ? 'New page' : 'New record';
  const creation = useMutation({
    mutationFn: async (request: { nodeId: string; name: string }) => {
      const result = await window.colanode.executeMutation({
        type: 'workspace.browse.create',
        userId,
        parentId,
        kind,
        ...request,
      });
      if (!result.success) throw new Error(result.error.message);
      return result.output.nodeId;
    },
  });

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (creation.isPending) return;
        setOpen(next);
      }}
    >
      <DialogTrigger asChild>
        <Button type="button" variant="outline" size="sm" disabled={!available}>
          {label}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{label}</DialogTitle>
          <DialogDescription>
            Create {kind === 'page' ? 'a page' : 'a record'} in {parentName}.
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (creation.isPending || !available || !name.trim()) return;
            // Repeat the same request if the server saved the item and the
            // response did not arrive.
            intent.current ??= {
              nodeId: generateId(kind === 'page' ? IdType.Page : IdType.Record),
              name: name.trim(),
            };
            creation.mutate(intent.current, {
              onSuccess: (nodeId) => {
                intent.current = undefined;
                setName('');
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
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={256}
            readOnly={intent.current !== undefined}
            required
          />
          {!available && (
            <p role="status">Creation is available while connected.</p>
          )}
          {creation.isError && <p role="alert">{creation.error.message}</p>}
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={creation.isPending}
              onClick={() => setOpen(false)}
            >
              Close
            </Button>
            <Button
              type="submit"
              disabled={!available || creation.isPending || !name.trim()}
            >
              {creation.isPending
                ? 'Creating…'
                : creation.isError
                  ? 'Retry creation'
                  : 'Create'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
