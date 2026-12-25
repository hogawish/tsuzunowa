// Added in the Tsuzunowa fork.
import { hasWorkspaceRole } from '@colanode/core/lib/permissions';
import type { WorkspaceRole } from '@colanode/core/types/workspaces';

const emailAddress = /([^\s@<>(),;:"]+)@[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi;

/** Whether this person may see the email addresses of other people. */
export const canSeeEmailAddresses = (
  role: WorkspaceRole | null | undefined
): boolean => !!role && hasWorkspaceRole(role, 'collaborator');

/** Leaves the part before the @ of every address in a name. */
export const hideEmailAddresses = (text: string): string =>
  text.replace(emailAddress, '$1');

/**
 * A person as somebody who may not see email addresses is given them. The
 * address becomes an empty text and stays present, because clients that are
 * already open store it in a column that must have a value.
 */
export const hideContactDetails = <
  T extends { email: string; name: string; customName?: string | null },
>(
  user: T
): T => ({
  ...user,
  email: '',
  name: hideEmailAddresses(user.name),
  ...(user.customName && { customName: hideEmailAddresses(user.customName) }),
});
