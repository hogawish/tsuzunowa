import { toast } from 'sonner';

import type {
  FieldChangeInput,
  FieldChangePreview,
  FieldChangeStatus,
} from '@colanode/core';
import { fieldTypeName } from '@colanode/ui/lib/field-types';

export const previewFieldChange = async (
  userId: string,
  change: FieldChangeInput
): Promise<FieldChangePreview> => {
  const response = await window.colanode.executeMutation({
    type: 'field.change',
    action: 'preview',
    userId,
    change,
  });
  if (!response.success) throw new Error(response.error.message);
  if (response.output.action !== 'preview')
    throw new Error('Could not check this column.');
  return response.output.preview;
};

const readStatus = async (
  input:
    | { action: 'start'; userId: string; change: FieldChangeInput }
    | { action: 'status' | 'cancel'; userId: string; databaseId: string }
): Promise<FieldChangeStatus> => {
  const response = await window.colanode.executeMutation({
    type: 'field.change',
    ...input,
  });
  if (!response.success) throw new Error(response.error.message);
  if (response.output.action === 'preview')
    throw new Error('Could not change this column.');
  return response.output.status;
};

export const readFieldChange = (userId: string, databaseId: string) =>
  readStatus({ action: 'status', userId, databaseId });
export const cancelFieldChange = (userId: string, databaseId: string) =>
  readStatus({ action: 'cancel', userId, databaseId });

const watched = new Set<string>();
const wait = (time: number) =>
  new Promise((resolve) => setTimeout(resolve, time));

/**
 * Says how far a change has come, until it is over. It stays on screen while
 * the person goes on working, also on another page.
 */
export const watchFieldChange = async (
  userId: string,
  databaseId: string,
  name: string,
  first: FieldChangeStatus
) => {
  if (watched.has(databaseId)) return;
  watched.add(databaseId);
  const type = first.type ? fieldTypeName(first.type) : 'another type';
  const id = `field-change-${databaseId}`;
  let status = first;
  let failures = 0;
  try {
    while (status.phase === 'running') {
      toast.loading(`Changing “${name}” to ${type}…`, {
        id,
        description:
          status.total > 0
            ? `${status.processed.toLocaleString()} of ${status.total.toLocaleString()} rows. You can go on working.`
            : undefined,
        action: {
          label: 'Stop',
          onClick: (event) => {
            event.preventDefault();
            cancelFieldChange(userId, databaseId).catch(() => {
              toast.error('Could not stop the change. Try again.');
            });
          },
        },
      });
      await wait(1_000);
      try {
        status = await readFieldChange(userId, databaseId);
        failures = 0;
      } catch {
        // The change goes on without this device, so a lost connection only
        // means there is nothing to say for a while.
        failures += 1;
        if (failures > 60) {
          toast.dismiss(id);
          return;
        }
      }
    }
    const settled = { id, action: undefined, description: undefined };
    if (status.phase === 'done')
      toast.success(`“${name}” is now ${type}.`, {
        ...settled,
        description:
          status.unconverted > 0
            ? `${status.unconverted.toLocaleString()} ${status.unconverted === 1 ? 'value' : 'values'} could not be converted. The original text is still in the cell.`
            : undefined,
      });
    else if (status.phase === 'cancelled')
      toast.info(`“${name}” was not changed.`, settled);
    else
      toast.error(`“${name}” was not changed.`, {
        ...settled,
        description: status.message,
      });
  } finally {
    watched.delete(databaseId);
  }
};

export const startFieldChange = async (
  userId: string,
  name: string,
  change: FieldChangeInput
) => {
  const status = await readStatus({ action: 'start', userId, change });
  void watchFieldChange(userId, change.databaseId, name, status);
};
