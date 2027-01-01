import type { FastifyRequest } from 'fastify';
import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  ApiErrorCode,
  type IpRange,
  type IpRestrictionObstacle,
  type IpRestrictionPreview,
  type IpRestrictionResult,
  type IpRestrictionSettings,
  ipRestrictionChangeInputSchema,
  ipRestrictionPreviewInputSchema,
  ipRestrictionVersionInputSchema,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { canDelegateManagement } from '@colanode/server/lib/agent-management';
import { eventBus } from '@colanode/server/lib/event-bus';
import {
  createMatcher,
  normalizeAddress,
} from '@colanode/server/lib/ip-restriction/addresses';
import {
  checkRanges,
  findObstacle,
} from '@colanode/server/lib/ip-restriction/obstacles';
import {
  findSharedAddress,
  previewIpRestriction,
} from '@colanode/server/lib/ip-restriction/preview';
import {
  changeIpRestriction,
  effectiveState,
  finishIpRestriction,
  isExpired,
  isSuspendedByConfiguration,
  putBackIfExpired,
  readIpRestriction,
} from '@colanode/server/lib/ip-restriction/settings';
import {
  readReauthenticationMethods,
  refuseReauthentication,
} from '@colanode/server/lib/reauthentication';
import { ipRestriction } from '@colanode/server/services/ip-restriction-service';

const pageSize = 20;

const denied = {
  code: ApiErrorCode.Forbidden,
  message: 'Server operator access is required.',
};
const problem = (message: string) => ({
  code: ApiErrorCode.BadRequest,
  message,
});
const stale = {
  code: ApiErrorCode.Unknown,
  message: 'This setting changed. Review it and try again.',
};
const waiting = {
  code: ApiErrorCode.Unknown,
  message:
    'A change is waiting for its confirmation. Keep it or undo it before you change anything else.',
};

const describeObstacle = ({ code, address }: IpRestrictionObstacle) => {
  switch (code) {
    case 'proxies-not-configured':
      return 'Set trustedProxies in the server configuration first. Until then, the server cannot rely on the addresses it sees.';
    case 'unlisted-proxy':
      return `Your request came through ${address}, which reports addresses for others but is not listed in trustedProxies.`;
    case 'hidden-address':
      return `The server sees you as ${address}, which is a proxy or its own container network. Your real address is hidden.`;
    case 'unreadable-address':
      return 'The server cannot read your IP address.';
  }
};

const ownAddress = (request: FastifyRequest) =>
  normalizeAddress(request.client.ip);

const includesOwn = (request: FastifyRequest, ranges: IpRange[]) =>
  createMatcher(ranges.map((range) => range.cidr))(ownAddress(request));

const isOperator = (accountId: string) =>
  database
    .transaction()
    .execute((tx) => canDelegateManagement(tx, accountId, null));

/** This server applies the change before it answers, the others right after. */
const applyChange = async () => {
  await ipRestriction.reload();
  eventBus.publish({ type: 'ip-restriction.updated' });
};

export const ipRestrictionRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.addHook('onRequest', (_request, reply, next) => {
    reply.header('Cache-Control', 'private, no-store');
    next();
  });
  instance.addHook('preHandler', async (request, reply) => {
    if (!(await isOperator(request.account.id)))
      return reply.code(403).send(denied);
  });

  instance.get(
    '/',
    {
      schema: {
        querystring: z.object({
          before: z.coerce.number().int().positive().optional(),
        }),
      },
    },
    async (request) => {
      let stored = await readIpRestriction();
      if (isExpired(stored)) {
        if (await putBackIfExpired()) await applyChange();
        stored = await readIpRestriction();
      }
      const history = await database
        .selectFrom('ip_restriction_settings_audit as audit')
        .leftJoin('accounts as actor', 'actor.id', 'audit.actor_account_id')
        .selectAll('audit')
        .select('actor.name as actor_name')
        .$if(request.query.before !== undefined, (query) =>
          query.where('audit.sequence', '<', request.query.before!)
        )
        .orderBy('audit.sequence', 'desc')
        .limit(pageSize + 1)
        .execute();
      const output: IpRestrictionSettings = {
        ...effectiveState(stored),
        version: stored.version,
        confirmBy: stored.confirm_by?.toISOString() ?? null,
        confirmInMs: stored.confirm_in_ms,
        previous: stored.previous,
        suspended: isSuspendedByConfiguration(),
        address: ownAddress(request),
        obstacle: findObstacle(request),
        sharedAddress: await findSharedAddress(),
        verification: await readReauthenticationMethods(request.account),
        waitingServers: await ipRestriction.countWaitingServers(stored.version),
        history: history.slice(0, pageSize).map((entry) => ({
          sequence: entry.sequence,
          action: entry.action,
          actorId: entry.actor_account_id,
          actorName: entry.actor_name,
          previous: entry.previous,
          next: entry.next,
          changedAt: entry.changed_at.toISOString(),
        })),
        nextCursor:
          history.length > pageSize ? history[pageSize - 1]!.sequence : null,
      };
      return output;
    }
  );

  instance.post(
    '/preview',
    { schema: { body: ipRestrictionPreviewInputSchema } },
    async (request) => {
      const checked = checkRanges(request.body.ranges);
      const ranges = 'ranges' in checked ? checked.ranges : [];
      const output: IpRestrictionPreview = {
        address: ownAddress(request),
        includesYou: includesOwn(request, ranges),
        problem: 'problem' in checked ? checked.problem : null,
        ...(await previewIpRestriction(ranges)),
      };
      return output;
    }
  );

  instance.put(
    '/',
    { schema: { body: ipRestrictionChangeInputSchema } },
    async (request, reply) => {
      const {
        enabled,
        expectedVersion,
        currentPassword,
        googleCode,
        providerConfirmation,
      } = request.body;
      const checked = checkRanges(request.body.ranges);
      if ('problem' in checked)
        return reply.code(400).send(problem(checked.problem));
      const { ranges } = checked;
      if (enabled) {
        const obstacle = findObstacle(request);
        if (obstacle)
          return reply.code(400).send(problem(describeObstacle(obstacle)));
        if (!includesOwn(request, ranges))
          return reply
            .code(400)
            .send(
              problem(
                `Your own address, ${ownAddress(request)}, is not in the list. You would shut yourself out.`
              )
            );
      }
      const refusal = await refuseReauthentication(
        request.account,
        { currentPassword, googleCode, providerConfirmation },
        'ip-restriction'
      );
      if (refusal) {
        const { status, ...error } = refusal;
        return reply.code(status).send(error);
      }

      const result = await database.transaction().execute(async (tx) => {
        if (!(await canDelegateManagement(tx, request.account.id, null)))
          return 'denied' as const;
        return changeIpRestriction(tx, {
          actorId: request.account.id,
          next: { enabled, ranges },
          expectedVersion,
        });
      });
      if (result === 'denied') return reply.code(403).send(denied);
      if (result === 'waiting') return reply.code(409).send(waiting);
      if (result === 'stale') return reply.code(409).send(stale);
      await applyChange();
      return result satisfies IpRestrictionResult;
    }
  );

  for (const { url, keep } of [
    { url: '/confirm', keep: true },
    { url: '/undo', keep: false },
  ])
    instance.post(
      url,
      { schema: { body: ipRestrictionVersionInputSchema } },
      async (request, reply) => {
        const result = await database.transaction().execute(async (tx) => {
          if (!(await canDelegateManagement(tx, request.account.id, null)))
            return 'denied' as const;
          return finishIpRestriction(tx, {
            actorId: request.account.id,
            expectedVersion: request.body.expectedVersion,
            keep,
          });
        });
        if (result === 'denied') return reply.code(403).send(denied);
        if (result === 'stale') return reply.code(409).send(stale);
        await applyChange();
        return result satisfies IpRestrictionResult;
      }
    );
  done();
};
