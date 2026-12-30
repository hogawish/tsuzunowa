import { Readable } from 'node:stream';

import type { FastifyReply } from 'fastify';
import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  ApiErrorCode,
  serverMeasures,
  usageKeptDays,
  usageRangeSchema,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { canDelegateManagement } from '@colanode/server/lib/agent-management';
import {
  readMeasurementPoints,
  readMeasurements,
} from '@colanode/server/lib/usage/measurements';
import { rawCsv } from '@colanode/server/lib/usage/raw-csv';
import {
  readUsageOverview,
  readUsageSeries,
} from '@colanode/server/lib/usage/report';

const isOperator = (accountId: string) =>
  database
    .transaction()
    .execute((tx) => canDelegateManagement(tx, accountId, null));

const deny = (reply: FastifyReply) =>
  reply.code(403).send({
    code: ApiErrorCode.Forbidden,
    message: 'Server operator access is required.',
  });

export const serverUsageRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.addHook('onRequest', async (_, reply) => {
    reply.header('Cache-Control', 'private, no-store');
  });
  instance.get('/', async (request, reply) =>
    (await isOperator(request.account.id))
      ? readUsageOverview(database)
      : deny(reply)
  );
  instance.get(
    '/measurements',
    { schema: { querystring: z.strictObject({ range: usageRangeSchema }) } },
    async (request, reply) =>
      (await isOperator(request.account.id))
        ? readMeasurements(database, request.query.range)
        : deny(reply)
  );
  instance.get(
    '/measurements/points',
    {
      schema: {
        querystring: z.strictObject({
          range: usageRangeSchema,
          measure: z.enum(Object.keys(serverMeasures)),
        }),
      },
    },
    async (request, reply) =>
      (await isOperator(request.account.id))
        ? readMeasurementPoints(
            database,
            request.query.range,
            request.query.measure
          )
        : deny(reply)
  );
  instance.get(
    '/readings.csv',
    {
      schema: {
        querystring: z
          .strictObject({ from: z.iso.datetime(), to: z.iso.datetime() })
          .transform(({ from, to }) => ({
            from: new Date(from),
            to: new Date(to),
          }))
          .refine(
            ({ from, to }) =>
              from < to &&
              to.getTime() - from.getTime() <= (usageKeptDays + 1) * 86_400_000,
            { error: 'The period is empty or too long.' }
          ),
      },
    },
    async (request, reply) => {
      if (!(await isOperator(request.account.id))) return deny(reply);
      const { from, to } = request.query;
      const name = [from, to].map((at) => at.toISOString().slice(0, 10));
      reply.header(
        'Content-Disposition',
        `attachment; filename="server-readings-${name.join('-to-')}.csv"`
      );
      return reply
        .type('text/csv; charset=utf-8')
        .send(Readable.from(rawCsv(database, from, to), { objectMode: false }));
    }
  );
  instance.get(
    '/series',
    {
      schema: {
        querystring: z
          .strictObject({
            range: usageRangeSchema,
            workspaceId: z.string().min(1).max(30).optional(),
            spaceId: z.string().min(1).max(30).optional(),
          })
          .refine((query) => !query.spaceId || query.workspaceId, {
            error: 'A Space needs its Workspace.',
          }),
      },
    },
    async (request, reply) =>
      (await isOperator(request.account.id))
        ? readUsageSeries(database, request.query, request.account.id)
        : deny(reply)
  );
  done();
};
