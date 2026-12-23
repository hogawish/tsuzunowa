export type ReauthenticationRefusal =
  | 'verification-required'
  | 'account-not-loaded'
  | 'server-mismatch'
  | 'account-id-mismatch'
  | 'account-replaced'
  | 'already-signed-in';

const messages: Record<ReauthenticationRefusal, string> = {
  'verification-required':
    'The server wants this email verified before it can sign in.',
  'account-not-loaded':
    'This device could not open its saved copy of this account.',
  'server-mismatch': 'The saved account belongs to a different server.',
  'account-id-mismatch':
    'This is not the original account saved on this device. The server returned a different account for this email.',
  'account-replaced':
    'The saved account changed while signing in. Please try again.',
  'already-signed-in': 'This account is already signed in. Reload to continue.',
};

/**
 * Says why a sign-in could not restore a saved account, and records it. Only
 * identifiers are included, never the email, password or token.
 */
export const describeReauthenticationRefusal = (
  reason: ReauthenticationRefusal,
  ids: { savedAccountId: string; serverAccountId?: string }
): string => {
  console.warn('Sign-in could not restore the saved account.', {
    reason,
    ...ids,
  });
  const server = ids.serverAccountId ? `, server ${ids.serverAccountId}` : '';
  return `${messages[reason]} (${reason}: saved ${ids.savedAccountId}${server})`;
};
