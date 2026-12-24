import type { LocalNode } from '@colanode/client/types';

import type { TransferOutside, TransferPerson } from './format';

// One query names its ids one by one, so a long list goes in parts.
const LOOKUP_SIZE = 500;

/** The nodes of this list that this person can read here. */
export const findLocalNodes = async (
  userId: string,
  ids: readonly string[]
): Promise<LocalNode[]> => {
  const found: LocalNode[] = [];
  const unique = [...new Set(ids)];
  for (let start = 0; start < unique.length; start += LOOKUP_SIZE)
    found.push(
      ...(await window.colanode.executeQuery({
        type: 'node.list',
        userId,
        filters: [
          {
            field: ['id'],
            operator: 'in',
            value: unique.slice(start, start + LOOKUP_SIZE),
          },
        ],
        sorts: [],
      }))
    );
  return found;
};

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Downloads one attachment. The server takes a limited number of requests a
 * minute, so a refusal for that reason is waited out instead of leaving the
 * attachment behind.
 */
const download = async (url: string, headers: Record<string, string>) => {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, {
      headers,
      cache: 'no-store',
      signal: AbortSignal.timeout(300_000),
    });
    if (response.ok) return response.blob();
    if (response.status !== 429 || attempt >= 3)
      throw new Error('An attachment could not be loaded.');
    const seconds = Number(response.headers.get('retry-after') ?? NaN);
    await wait(
      Number.isFinite(seconds)
        ? Math.min(Math.max(seconds, 1), 120) * 1000
        : 60_000
    );
  }
};

export const createExportReader = (userId: string, accountId: string) => ({
  read: async (id: string, offset: number) => {
    const response = await window.colanode.executeMutation({
      type: 'page.share',
      action: 'read-export',
      pageId: id,
      offset,
      userId,
    });
    if (!response.success) throw new Error(response.error.message);
    if (response.output.action !== 'read-export')
      throw new Error('The server did not return export content.');
    return response.output.snapshot;
  },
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
  readFile: async (id: string) => {
    const request = await window.colanode.executeQuery({
      type: 'file.download.request.get',
      id,
      userId,
    });
    if (!request) throw new Error('An attachment is not available.');
    return download(request.url, request.headers);
  },
  readIcon: async (avatarId: string) => {
    // The first request only starts the download.
    for (let attempt = 0; attempt < 10; attempt++) {
      const avatar = await window.colanode.executeQuery({
        type: 'avatar.get',
        accountId,
        avatarId,
      });
      if (avatar) return (await fetch(avatar.url)).blob();
      await wait(500);
    }
    return null;
  },
});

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
