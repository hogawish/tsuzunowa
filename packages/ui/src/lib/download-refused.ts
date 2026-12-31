import { ApiErrorCode } from '@colanode/core';

/** The space does not let this person download the file. */
export class DownloadRefusedError extends Error {
  constructor() {
    super('You may not download files in this space.');
  }
}

export const isDownloadRefused = async (response: Response) => {
  if (response.status !== 403) return false;
  const body = await response.json().catch(() => null);
  return body?.code === ApiErrorCode.FileDownloadNotAllowed;
};
