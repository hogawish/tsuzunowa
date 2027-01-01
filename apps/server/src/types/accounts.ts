export type AccountAttributes = {
  googleId?: string | null;
  // Set once the owner of the account's address entered an emailed code.
  emailVerified?: boolean;
};

/** How a session began. `server-link` is the way in when nothing else works. */
export type SignInMethod =
  | 'password'
  | 'google'
  | 'email-code'
  | 'setup-link'
  | 'provider'
  | 'server-link';
