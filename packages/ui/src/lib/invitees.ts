import { type InviteeCandidate, isValidEmail } from '@colanode/core';

/** Someone picked from the search, or only an address typed in full. */
export type Invitee = Pick<InviteeCandidate, 'email'> &
  Partial<InviteeCandidate>;

export type InviteLink = { email: string; url: string };

export const isSameEmail = (a: string, b: string) =>
  a.trim().toLowerCase() === b.trim().toLowerCase();

/** The picked people, with an address left in the field that was not added. */
export const readInvitees = (people: Invitee[], text: string): Invitee[] => {
  const email = text.trim();
  return isValidEmail(email) &&
    !people.some((person) => isSameEmail(person.email, email))
    ? [...people, { email }]
    : people;
};

/** What stays in the field after inviting: text that was not an address. */
export const readRemainingText = (text: string) =>
  isValidEmail(text.trim()) ? '' : text;

/**
 * Invites one after another. A failure does not stop the others, so that only
 * the people who still need it are tried again.
 */
export const inviteEach = async (
  people: Invitee[],
  invite: (email: string) => Promise<string | undefined>
) => {
  const links: InviteLink[] = [];
  const failed: Invitee[] = [];
  const errors: string[] = [];
  for (const person of people) {
    try {
      const url = await invite(person.email);
      if (url) links.push({ email: person.email, url });
    } catch (cause) {
      failed.push(person);
      errors.push(
        `${person.name ?? person.email}: ${
          cause instanceof Error ? cause.message : 'Could not send the invite.'
        }`
      );
    }
  }
  return { links, failed, errors };
};
