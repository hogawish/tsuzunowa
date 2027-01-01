import type {
  OwnProviderLink,
  ProviderPreview,
  ProviderPreviewInput,
  SignInProviderOverview,
} from '@colanode/core';

export type SignInProviderQueryInput = {
  type: 'sign-in-provider.get';
  accountId: string;
};

export type OwnSignInProviderQueryInput = {
  type: 'sign-in-provider.own';
  accountId: string;
};

export type SignInProviderPreviewQueryInput = {
  type: 'sign-in-provider.preview';
  accountId: string;
} & ProviderPreviewInput;

declare module '@colanode/client/queries' {
  interface QueryMap {
    'sign-in-provider.get': {
      input: SignInProviderQueryInput;
      output: SignInProviderOverview;
    };
    'sign-in-provider.own': {
      input: OwnSignInProviderQueryInput;
      output: OwnProviderLink;
    };
    'sign-in-provider.preview': {
      input: SignInProviderPreviewQueryInput;
      output: ProviderPreview;
    };
  }
}
