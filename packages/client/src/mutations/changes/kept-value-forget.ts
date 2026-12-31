export type KeptValueForgetMutationInput = {
  type: 'kept.value.forget';
  userId: string;
  nodeId: string;
  place: string;
  createdAt: string;
};

export type KeptValueForgetMutationOutput = {
  success: boolean;
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'kept.value.forget': {
      input: KeptValueForgetMutationInput;
      output: KeptValueForgetMutationOutput;
    };
  }
}
