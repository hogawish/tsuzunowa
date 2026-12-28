export type AccountAttributes = {
  googleId?: string | null;
  // Set once the owner of the account's address entered an emailed code.
  emailVerified?: boolean;
};
