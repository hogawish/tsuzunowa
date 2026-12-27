import type { FastifyReply, FastifyRequest } from 'fastify';

import { ApiErrorCode } from '@colanode/core';
import { isMissingUpload } from '@colanode/server/lib/personal-uploads';

const field = (error: unknown, name: string): unknown =>
  error && typeof error === 'object'
    ? (error as Record<string, unknown>)[name]
    : undefined;

/** What the storage calls the failure. The message can name places inside it. */
export const failureName = (error: unknown): string => {
  const code = field(error, 'code');
  if (typeof code === 'string' || typeof code === 'number') return `${code}`;
  const name = field(error, 'name');
  return typeof name === 'string' ? name : 'Unknown';
};

/**
 * Whether the storage answered that it has no such file. A bucket or container
 * that is not there is a fault of the storage, though it also answers 404.
 */
export const isMissingFile = (error: unknown): boolean => {
  const name = failureName(error);
  if (name === 'NoSuchBucket' || name === 'ContainerNotFound') return false;
  return name === 'NoSuchKey' || isMissingUpload(error);
};

/**
 * Answers a read that failed. Only a file the storage does not have is gone.
 * Clients leave such a file out for good, so a storage that cannot be reached
 * gets an answer that tells them to come back.
 */
export const sendReadFailure = (
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown,
  missing: { code?: ApiErrorCode; message: string }
) => {
  if (isMissingFile(error)) return reply.code(404).send(missing);

  request.log.error(
    { storageError: failureName(error) },
    'A stored file could not be read'
  );
  return reply.code(503).send({
    code: ApiErrorCode.FileUnavailable,
    message: 'This file cannot be read right now. Please try again later.',
  });
};
