export type BrowserStorageClearMutationInput = {
  type: 'browser.storage.clear';
};

export type BrowserStorageClearMutationOutput = {
  success: boolean;
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'browser.storage.clear': {
      input: BrowserStorageClearMutationInput;
      output: BrowserStorageClearMutationOutput;
    };
  }
}
