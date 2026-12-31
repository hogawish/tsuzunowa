import { readRetryAfter } from '@colanode/client/lib';
import { MutationErrorCode } from '@colanode/client/mutations';
import type { LocalNode } from '@colanode/client/types';
import { getIdType, IdType } from '@colanode/core';
import {
  DownloadRefusedError,
  isDownloadRefused,
} from '@colanode/ui/lib/download-refused';
import {
  createRequestLimit,
  Limited,
  untilAborted,
  wait,
} from '@colanode/ui/lib/request-limit';

import type { TransferOutside, TransferPerson } from './format';

// One query names its ids one by one, so a long list goes in parts.
const LOOKUP_SIZE = 500;

/** The nodes of this list that this person can read here. */
export const findLocalNodes = async (
  userId: string,
  ids: readonly string[]
): Promise<LocalNode[]> => {
  const unique = [...new Set(ids)];
  const isFile = (id: string) => getIdType(id) === IdType.File;
  // A file named here may not have been opened on this device yet.
  await askFor(userId, 'id', unique.filter(isFile));
  const found = await listNodes(userId, unique);
  // Neither may something archived.
  const known = new Set(found.map((node) => node.id));
  const missing = unique.filter((id) => !known.has(id) && !isFile(id));
  if ((await askFor(userId, 'node', missing)).includes('ready'))
    found.push(...(await listNodes(userId, missing)));
  return found;
};

const askFor = async (
  userId: string,
  by: 'id' | 'node',
  ids: readonly string[]
) => {
  const asked = await Promise.all(
    ids.map((id) =>
      window.colanode
        .executeMutation({ type: 'file.ahead.fetch', userId, by, id })
        .catch(() => undefined)
    )
  );
  const statuses = asked.map((item) =>
    item?.success ? item.output.status : undefined
  );
  // Without an answer it would be taken for one that is gone.
  if (statuses.includes('failed'))
    throw new Error(
      'Some of this is not on this device. Connect to the server and try again.'
    );
  return statuses;
};

/** The nodes on this device with one of these ids, or in one of them. */
export const listNodes = async (
  userId: string,
  ids: readonly string[],
  by: 'id' | 'parentId' = 'id'
) => {
  const found: LocalNode[] = [];
  for (let start = 0; start < ids.length; start += LOOKUP_SIZE)
    found.push(
      ...(await window.colanode.executeQuery({
        type: 'node.list',
        userId,
        filters: [
          {
            field: [by],
            operator: 'in',
            value: ids.slice(start, start + LOOKUP_SIZE),
          },
        ],
        sorts: [],
      }))
    );
  return found;
};

/**
 * Reads what an export needs from the server. Once a signal is aborted, its
 * reads fail at once and no other request follows.
 */
export const createExportReader = (
  userId: string,
  accountId: string,
  onWait?: (message: string | null) => void
) => {
  const outlastLimit = createRequestLimit(onWait);
  return {
    read: (id: string, offset: number, signal?: AbortSignal) =>
      outlastLimit(async () => {
        const response = await window.colanode.executeMutation({
          type: 'page.share',
          action: 'read-export',
          pageId: id,
          offset,
          reportLimit: true,
          userId,
        });
        if (!response.success) {
          if (response.error.code === MutationErrorCode.TooManyRequests)
            return new Limited(response.error.retryAfter);
          throw new Error(response.error.message);
        }
        if (response.output.action !== 'read-export')
          throw new Error('The server did not return export content.');
        return response.output.snapshot;
      }, signal),
    /** Many at once, without what is in them. */
    readAttributes: (ids: string[], signal?: AbortSignal) =>
      outlastLimit(async () => {
        const answer = await window.colanode.executeQuery({
          type: 'node.states.get',
          userId,
          ids,
        });
        return answer.nodes
          ? new Map(answer.nodes.map((node) => [node.id, node.attributes]))
          : new Limited(answer.retryAfter);
      }, signal),
    findNodes: async (ids: string[]): Promise<TransferOutside[]> =>
      (await findLocalNodes(userId, ids)).map((node) => ({
        id: node.id,
        name: 'name' in node && node.name ? node.name : 'Untitled',
        kind: node.type,
      })),
    findPeople: async (ids: string[]): Promise<TransferPerson[]> => {
      const users = await window.colanode.executeQuery({
        type: 'user.list',
        userId,
      });
      const byId = new Map(users.map((user) => [user.id, user]));
      return ids.map((id) => {
        const user = byId.get(id);
        return {
          id,
          name: user?.customName || user?.name || 'Unknown person',
          ...(user?.email && { email: user.email }),
        };
      });
    },
    /** For a file that is already shown, and so not read again. */
    canDownload: (id: string) =>
      window.colanode.executeQuery({
        type: 'file.download.permission.get',
        fileId: id,
        userId,
        fresh: true,
      }),
    readFile: async (id: string, signal?: AbortSignal) => {
      signal?.throwIfAborted();
      const request = await untilAborted(
        window.colanode.executeQuery({
          type: 'file.download.request.get',
          id,
          purpose: 'export',
          userId,
        }),
        signal
      );
      if (!request)
        throw new Error(
          'A page file is unavailable. Please check its access and try again.'
        );
      return outlastLimit(async () => {
        const response = await fetch(request.url, {
          headers: request.headers,
          cache: 'no-store',
          signal: signal
            ? AbortSignal.any([signal, AbortSignal.timeout(300_000)])
            : AbortSignal.timeout(300_000),
        });
        if (response.status === 429)
          return new Limited(readRetryAfter(response.headers));
        if (await isDownloadRefused(response)) throw new DownloadRefusedError();
        if (!response.ok)
          throw new Error(
            'Could not load a page file. Please check its access and try again.'
          );
        return response.blob();
      }, signal);
    },
    readIcon: async (avatarId: string, signal?: AbortSignal) => {
      // The first request only starts the download.
      for (let attempt = 0; attempt < 10; attempt++) {
        signal?.throwIfAborted();
        const avatar = await untilAborted(
          window.colanode.executeQuery({
            type: 'avatar.get',
            accountId,
            avatarId,
          }),
          signal
        );
        if (avatar) return (await fetch(avatar.url, { signal })).blob();
        await wait(500, signal);
      }
      return null;
    },
  };
};

/**
 * Finds the person each person of the file is here: the same id, then the same
 * email address, then a name only one person has.
 */
export const matchPeople = (
  people: readonly TransferPerson[],
  users: readonly { id: string; name: string; email: string }[]
): Map<string, string | null> => {
  const only = <T>(items: T[]) => (items.length === 1 ? items[0]! : null);
  const same = (a: string, b: string) =>
    a.normalize('NFKC').trim().toLowerCase() ===
    b.normalize('NFKC').trim().toLowerCase();
  return new Map(
    people.map((person) => {
      const match =
        users.find((user) => user.id === person.id) ??
        only(
          users.filter((user) => person.email && same(user.email, person.email))
        ) ??
        (people.filter((other) => same(other.name, person.name)).length === 1
          ? only(users.filter((user) => same(user.name, person.name)))
          : null);
      return [person.id, match?.id ?? null];
    })
  );
};
