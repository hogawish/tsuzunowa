import { readOpenableUrl } from '@colanode/core';

/** Opens an address in a new tab that has no hold on this one. */
export const openExternalUrl = (address: string) => {
  const url = readOpenableUrl(address);
  if (url) window.open(url, '_blank', 'noopener,noreferrer');
};
