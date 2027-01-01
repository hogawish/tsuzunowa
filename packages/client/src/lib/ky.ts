import { HTTPError, type Options } from 'ky';

import { ApiErrorCode, ApiErrorOutput } from '@colanode/core';

/**
 * The server is not used from this address. That says nothing about what the
 * person may see, so it is not an HTTPError: every caller handles it as a
 * server that cannot be reached.
 */
export class AddressRefusedError extends Error {
  constructor(
    message: string,
    readonly address: string | null
  ) {
    super(message);
    this.name = 'AddressRefusedError';
  }
}

export const readAddressRefusal = (
  status: number | undefined,
  body: string
): AddressRefusedError | null => {
  if (status !== 403) return null;
  try {
    const error = JSON.parse(body);
    if (error?.code !== ApiErrorCode.IpNotAllowed) return null;
    return new AddressRefusedError(
      String(error.message),
      typeof error.ip === 'string' ? error.ip : null
    );
  } catch {
    return null;
  }
};

/** Request options that tell a refused address apart from a missing right. */
export const refusalOptions = (
  onRefused?: (url: string, error: AddressRefusedError) => void
): Options => ({
  hooks: {
    afterResponse: [
      async (request, _options, response) => {
        if (
          response.status !== 403 ||
          !response.headers.get('content-type')?.includes('application/json')
        )
          return;
        const refusal = readAddressRefusal(
          response.status,
          await response.clone().text()
        );
        if (!refusal) return;
        onRefused?.(request.url, refusal);
        throw refusal;
      },
    ],
  },
  retry: {
    // Asking again from the same address does not help.
    shouldRetry: ({ error }) =>
      error instanceof AddressRefusedError ? false : undefined,
  },
});

/**
 * Whether the server answered and said no. Without an answer, or from a server
 * that is busy or broken, nothing is known about what the person may see.
 */
export const isRefusal = (error: unknown): boolean =>
  error instanceof HTTPError &&
  error.response.status >= 400 &&
  error.response.status < 500 &&
  ![408, 425, 429].includes(error.response.status);

/** Whether the server has a file but cannot read it at the moment. */
export const isFileUnavailable = (error: unknown): boolean =>
  error instanceof HTTPError && error.response.status === 503;

/** Whether the space does not let this person download the file. */
export const isDownloadRefused = async (error: unknown) =>
  error instanceof HTTPError &&
  error.response.status === 403 &&
  (await parseApiError(error)).code === ApiErrorCode.FileDownloadNotAllowed;

export const parseApiError = async (
  error: unknown
): Promise<ApiErrorOutput> => {
  if (error instanceof AddressRefusedError)
    return { code: ApiErrorCode.IpNotAllowed, message: error.message };
  if (
    error instanceof Error ||
    (typeof DOMException !== 'undefined' && error instanceof DOMException)
  ) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') {
      return {
        code: ApiErrorCode.Unknown,
        message:
          'The server response was interrupted or timed out. Check the current state before retrying.',
      };
    }
    if (
      error instanceof TypeError &&
      /failed to fetch|networkerror|load failed|fetch failed/i.test(
        error.message
      )
    ) {
      return {
        code: ApiErrorCode.Unknown,
        message:
          'Could not reach the server. Check your connection and browser network permissions, and check the current state before retrying.',
      };
    }
  }
  if (error instanceof HTTPError) {
    try {
      const errorData = await error.response.json();
      if (errorData && errorData.code && errorData.message) {
        return errorData as ApiErrorOutput;
      }
    } catch {
      switch (error.response.status) {
        case 401:
          return {
            code: ApiErrorCode.Unauthorized,
            message: 'You are not authorized to perform this action',
          };
        case 403:
          return {
            code: ApiErrorCode.Forbidden,
            message: 'You are forbidden from performing this action',
          };
        case 404:
          return {
            code: ApiErrorCode.NotFound,
            message: 'Resource not found',
          };
        case 400:
          return {
            code: ApiErrorCode.BadRequest,
            message: 'Bad request',
          };
      }
    }
  }

  return {
    code: ApiErrorCode.Unknown,
    message: 'An unknown error occurred',
  };
};
