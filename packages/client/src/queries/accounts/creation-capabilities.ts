export type CreationCapabilityQueryInput = {
  type: 'creation.capability';
  accountId: string;
  userId?: string;
  management?: true;
};

declare module '@colanode/client/queries' {
  interface QueryMap {
    'creation.capability': {
      input: CreationCapabilityQueryInput;
      output: boolean;
    };
  }
}
