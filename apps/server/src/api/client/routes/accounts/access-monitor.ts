import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  type AccessItem,
  type AccessItemReport,
  type AccessPersonReport,
  type AccessReason,
  accessChangeKinds,
  ApiErrorCode,
  getItemRoleName,
  getRecordedRoleName,
  getSpaceRoleName,
  getWorkspaceRoleName,
  hasWorkspaceRole,
  WorkspaceStatus,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import {
  type AccessReader,
  createAccessReader,
  createOperatorAccessReader,
  mapWithLimit,
} from '@colanode/server/lib/access-monitor/access';
import {
  readServerAttention,
  readWorkspaceAttention,
} from '@colanode/server/lib/access-monitor/attention';
import { toCsv } from '@colanode/server/lib/access-monitor/csv';
import { readAccessHistory } from '@colanode/server/lib/access-monitor/history';
import { canDelegateManagement } from '@colanode/server/lib/agent-management';

const pageSize = 50;
const exportLimit = 10_000;

const id = z.string().min(1).max(30);
const historyFilter = z.object({
  workspaceId: id.optional(),
  kind: z.enum(accessChangeKinds).optional(),
  subject: id.optional(),
});

const itemLabel = (item: AccessItem | null) =>
  !item
    ? ''
    : (item.name ??
      (item.hidden ? '(name hidden)' : item.deleted ? '(deleted)' : ''));

const reasonLabel = (reason: AccessReason, itemType: string) => {
  switch (reason.via) {
    case 'direct':
      return `Added directly (${getItemRoleName(itemType, reason.role)})`;
    case 'group':
      return `Group ${reason.groupName} (${getSpaceRoleName(reason.role)})`;
    case 'share':
      return [
        `Page share ${reason.page.name ?? reason.page.id}`,
        reason.groupName && `to group ${reason.groupName}`,
        reason.includesEverything
          ? 'including everything below'
          : reason.includesFolders && 'including pages in folders',
        `(${getSpaceRoleName(reason.role)})`,
      ]
        .filter(Boolean)
        .join(' ');
    default:
      return 'Other';
  }
};

const reasonLabels = (reasons: AccessReason[], itemType: string) =>
  reasons.map((reason) => reasonLabel(reason, itemType)).join('; ');

// The role columns hold the values that the API and CSV imports use. The names
// people see in the app are added at the end, so that a file can be read, and
// whatever already picks columns by position or value keeps working.
const accessRows = (reports: AccessPersonReport[]) =>
  reports.flatMap(({ person, items }) =>
    items.map(({ item, role, reasons }) => [
      person.name,
      person.email,
      person.role,
      item.type,
      item.id,
      itemLabel(item),
      role,
      reasonLabels(reasons, item.type),
      getWorkspaceRoleName(person.role),
      getItemRoleName(item.type, role),
    ])
  );
const accessHeader = [
  'Person',
  'Email',
  'Workspace role',
  'Item type',
  'Item ID',
  'Item name',
  'Access',
  'Reasons',
  'Workspace role (name)',
  'Access (name)',
];

/**
 * Registered twice. Inside a workspace it serves that workspace to its owner
 * and administrators. Under server administration it serves every workspace,
 * named by `workspaceId`, to server operators.
 */
export const accessMonitorRoutes: FastifyPluginCallbackZod<{
  workspace?: boolean;
}> = (instance, { workspace: inWorkspace }, done) => {
  instance.addHook('preHandler', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const allowed = inWorkspace
      ? hasWorkspaceRole(request.workspace.user.role, 'admin')
      : await database
          .transaction()
          .execute((trx) =>
            canDelegateManagement(trx, request.account.id, null)
          );
    if (!allowed)
      return reply.code(403).send({
        code: ApiErrorCode.Forbidden,
        message: 'Only administrators can review access.',
      });
  });

  /** The workspace asked about. Null is the whole server. */
  const scopeOf = (request: FastifyRequest) =>
    inWorkspace
      ? request.workspace.id
      : ((request.query as { workspaceId?: string }).workspaceId ?? null);

  const readers = new WeakMap<
    FastifyRequest,
    Map<string, Promise<AccessReader>>
  >();
  const readerFor = (request: FastifyRequest) => (workspaceId: string) => {
    let known = readers.get(request);
    if (!known) readers.set(request, (known = new Map()));
    let reader = known.get(workspaceId);
    if (!reader) {
      reader = inWorkspace
        ? Promise.resolve(
            createAccessReader(workspaceId, request.workspace.user.id, {
              readsReasonsAs: request.workspace.user.role,
            })
          )
        : createOperatorAccessReader(workspaceId, request.account.id);
      known.set(workspaceId, reader);
    }
    return reader;
  };

  const missing = (reply: FastifyReply) =>
    reply
      .code(404)
      .send({ code: ApiErrorCode.NotFound, message: 'Not found.' });

  const query = z.object({ workspaceId: id.optional() });

  if (!inWorkspace)
    instance.get('/workspaces', async () => ({
      workspaces: await database
        .selectFrom('workspaces')
        .select(['id', 'name'])
        .where('status', '=', WorkspaceStatus.Active)
        .orderBy('name')
        .orderBy('id')
        .execute(),
    }));

  instance.get(
    '/history',
    {
      schema: {
        querystring: historyFilter.extend({
          before: z
            .string()
            .regex(/^\d{1,18}$/)
            .optional(),
        }),
      },
    },
    (request) =>
      readAccessHistory(
        scopeOf(request),
        readerFor(request),
        request.query,
        pageSize
      )
  );

  instance.get(
    '/people',
    { schema: { querystring: query } },
    async (request, reply) => {
      const scope = scopeOf(request);
      if (!scope) return missing(reply);
      return { people: await (await readerFor(request)(scope)).people() };
    }
  );

  instance.get(
    '/people/:userId',
    { schema: { querystring: query, params: z.looseObject({ userId: id }) } },
    async (request, reply) => {
      const scope = scopeOf(request);
      if (!scope) return missing(reply);
      const reader = await readerFor(request)(scope);
      const person = (await reader.people()).find(
        ({ userId }) => userId === request.params.userId
      );
      return person ? reader.readPerson(person) : missing(reply);
    }
  );

  instance.get(
    '/items',
    { schema: { querystring: query } },
    async (request, reply) => {
      const scope = scopeOf(request);
      if (!scope) return missing(reply);
      return { items: await (await readerFor(request)(scope)).items() };
    }
  );

  instance.get(
    '/items/:nodeId',
    { schema: { querystring: query, params: z.looseObject({ nodeId: id }) } },
    async (request, reply) => {
      const scope = scopeOf(request);
      if (!scope) return missing(reply);
      const reader = await readerFor(request)(scope);
      const report = await reader.readItemPeople(request.params.nodeId);
      if (!report) return missing(reply);
      return {
        ...report,
        canBecomeAdmin:
          !!inWorkspace &&
          request.workspace.user.role === 'owner' &&
          report.item.type === 'space' &&
          !report.people.some(
            ({ person, role }) =>
              person.userId === request.workspace.user.id && role === 'admin'
          ),
      } satisfies AccessItemReport;
    }
  );

  const attention = async (request: FastifyRequest) => {
    const scope = scopeOf(request);
    return scope
      ? readWorkspaceAttention(scope, await readerFor(request)(scope))
      : readServerAttention(readerFor(request));
  };
  instance.get('/attention', { schema: { querystring: query } }, attention);

  const sendCsv = (
    request: FastifyRequest,
    reply: FastifyReply,
    name: string,
    csv: string
  ) => {
    reply.header(
      'Content-Disposition',
      `attachment; filename="${name}-${new Date().toISOString().slice(0, 10)}.csv"`
    );
    return reply.type('text/csv; charset=utf-8').send(csv);
  };

  instance.get(
    '/export/history',
    { schema: { querystring: historyFilter } },
    async (request, reply) => {
      const page = await readAccessHistory(
        scopeOf(request),
        readerFor(request),
        request.query,
        exportLimit
      );
      const rows = page.entries.map((entry) => [
        entry.occurredAt,
        entry.workspace?.id,
        entry.workspace?.name,
        entry.actor.type,
        entry.actor.name ?? entry.actor.accountId,
        entry.actor.keyName ?? entry.actor.keyId,
        entry.actor.source,
        entry.kind,
        entry.action,
        entry.subject?.type,
        entry.subject?.id,
        entry.subject?.name,
        entry.subject?.email,
        entry.target?.type,
        entry.target?.id,
        itemLabel(entry.target),
        entry.before && JSON.stringify(entry.before),
        entry.after && JSON.stringify(entry.after),
        // Files get passed on. The reason itself stays in the app.
        entry.reason && 'Given',
        getRecordedRoleName(entry, entry.before),
        getRecordedRoleName(entry, entry.after),
      ]);
      if (page.nextBefore)
        rows.push([`Only the latest ${exportLimit} changes are included.`]);
      return sendCsv(
        request,
        reply,
        'access-history',
        toCsv(
          [
            'Time (UTC)',
            'Workspace ID',
            'Workspace',
            'Changed by (type)',
            'Changed by',
            'Key',
            'Source',
            'Kind',
            'Action',
            'About (type)',
            'About (ID)',
            'About (name)',
            'About (email)',
            'Item type',
            'Item ID',
            'Item name',
            'Before',
            'After',
            'Reason',
            'Role before (name)',
            'Role after (name)',
          ],
          rows
        )
      );
    }
  );

  instance.get(
    '/export/access',
    { schema: { querystring: query } },
    async (request, reply) => {
      const scope = scopeOf(request);
      if (!scope) return missing(reply);
      const reader = await readerFor(request)(scope);
      const reports = await mapWithLimit(
        await reader.people(),
        reader.readPerson
      );
      return sendCsv(
        request,
        reply,
        'current-access',
        toCsv(accessHeader, accessRows(reports))
      );
    }
  );

  instance.get(
    '/export/attention',
    { schema: { querystring: query } },
    async (request, reply) => {
      const report = await attention(request);
      const rows = [
        ...report.guests.flatMap(({ person, items }) =>
          items.map((grant) => [
            'Visible to a guest',
            person.name,
            person.email,
            grant.item.type,
            grant.item.id,
            itemLabel(grant.item),
            grant.role,
            reasonLabels(grant.reasons, grant.item.type),
            getItemRoleName(grant.item.type, grant.role),
          ])
        ),
        ...report.admins.map((admin) => [
          'Administrator',
          admin.name,
          admin.email,
          '',
          '',
          '',
          admin.role,
          `Last active: ${admin.lastActiveAt ?? 'no signed-in device'}${admin.unused ? ` (not in ${report.unusedDays} days)` : ''}`,
          admin.role === 'operator'
            ? 'Server operator'
            : getWorkspaceRoleName(admin.role),
        ]),
        ...report.keys.map((key) => [
          key.type === 'agent_key' ? 'Agent key' : 'Management key',
          key.accountName,
          '',
          'key',
          key.id,
          key.name,
          '',
          `Last used: ${key.lastUsedAt ?? 'never'}${key.unused ? ` (not in ${report.unusedDays} days)` : ''}; expires ${key.expiresAt}`,
        ]),
        ...report.openShares.map((share) => [
          'Page share without an end date',
          share.subject.name,
          '',
          share.page.type,
          share.page.id,
          itemLabel(share.page),
          share.role,
          share.includesEverything
            ? 'Including everything below'
            : share.includesFolders
              ? 'Including pages in folders'
              : '',
          getSpaceRoleName(share.role),
        ]),
        ...report.spacesWithFewAdmins.map(({ space, admin }) => [
          admin
            ? 'Space with one active admin'
            : 'Space without an active admin',
          admin?.name,
          admin?.email,
          space.type,
          space.id,
          itemLabel(space),
          admin && 'admin',
          '',
          admin && getSpaceRoleName('admin'),
        ]),
        ...report.recentStrong.map((entry) => [
          'Recently given strong access',
          entry.subject?.name,
          entry.subject?.email,
          entry.target?.type ?? 'server',
          entry.target?.id,
          itemLabel(entry.target),
          String(entry.after?.role ?? entry.kind),
          `${entry.occurredAt} by ${entry.actor.name ?? entry.actor.type}`,
          getRecordedRoleName(entry, entry.after),
        ]),
      ];
      return sendCsv(
        request,
        reply,
        'access-to-review',
        toCsv(
          [
            'List',
            'Who',
            'Email',
            'Item type',
            'Item ID',
            'Item name',
            'Access',
            'Details',
            'Access (name)',
          ],
          rows
        )
      );
    }
  );

  done();
};
