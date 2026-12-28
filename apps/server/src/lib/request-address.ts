import { AsyncLocalStorage } from 'node:async_hooks';

const currentAddress = new AsyncLocalStorage<string | null>();

export const runFromAddress = <T>(address: string | null, work: () => T): T =>
  currentAddress.run(address, work);

/** When and from where a key was used, for the row of the key. */
export const currentKeyUse = () => ({
  last_used_at: new Date(),
  last_used_ip: currentAddress.getStore() ?? null,
});
