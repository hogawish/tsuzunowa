/** What the person asking for the code entered, applied when it is used. */
export type AccountRegistration = {
  password: string; // hash
  name?: string;
};

export type AccountVerifyOtpAttributes = {
  accountId: string;
  registration?: AccountRegistration;
};

export type AccountPasswordResetOtpAttributes = {
  accountId: string;
};

export type Otp<T> = {
  id: string;
  expiresAt: string;
  otp: string;
  attributes: T;
};
