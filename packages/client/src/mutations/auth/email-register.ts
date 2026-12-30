import { LoginOutput } from '@colanode/core';

export type EmailRegisterMutationInput = {
  type: 'email.register';
  server: string;
  name: string;
  email: string;
  password: string;
  /** From the link that registers the server's first operator. */
  setupToken?: string;
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'email.register': {
      input: EmailRegisterMutationInput;
      output: LoginOutput;
    };
  }
}
