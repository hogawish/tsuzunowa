import { type ReactNode, useState } from 'react';

import type { AccessMonitorQueryInput } from '@colanode/client/queries';
import {
  type AccessChangeKind,
  type AccessGrant,
  type AccessHistoryEntry,
  type AccessItem,
  type AccessReason,
  type AccessState,
  accessChangeKinds,
  getItemRoleName,
  getRecordedRoleName,
  getSpaceRoleName,
  getWorkspaceRoleName,
} from '@colanode/core';
import { BecomeSpaceAdmin } from '@colanode/ui/components/accounts/become-space-admin';
import { Badge } from '@colanode/ui/components/ui/badge';
import { Button } from '@colanode/ui/components/ui/button';
import { Input } from '@colanode/ui/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@colanode/ui/components/ui/table';
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@colanode/ui/components/ui/tabs';
import { useQuery } from '@colanode/ui/hooks/use-query';

type Scope = Pick<
  AccessMonitorQueryInput,
  'accountId' | 'administration' | 'workspaceId'
>;

const options = { retry: false, gcTime: 0 } as const;
const selectClass = 'rounded border bg-background px-3 py-2 text-sm';
const muted = 'text-sm text-muted-foreground';

const kindLabels: Record<AccessChangeKind, string> = {
  workspace_role: 'Workspace role',
  account_status: 'Account status',
  space_access: 'Space access',
  page_share: 'Page share',
  page_invitation: 'Page invitation',
  space_invitation: 'Space invitation',
  group: 'Group',
  group_member: 'Group member',
  group_access: 'Group access',
  agent_key: 'Agent key',
  management_key: 'Management key',
  membership_delegation: 'Membership delegation',
  workspace_policy: 'Workspace settings',
  workspace_creation: 'Workspace creation',
  space_creation: 'Space creation',
  download_limit: 'Downloads',
  verification_mode: 'Account verification',
  server_operator: 'Server operator',
  ip_restriction: 'IP restriction',
  sign_in_provider: 'Sign-in provider',
  location: 'Page location',
};

const date = (value: string | null, missing: string) =>
  value ? new Date(value).toLocaleString() : missing;

const ItemName = ({ item }: { item: AccessItem }) => (
  <span className="whitespace-normal break-words">
    {item.name ??
      (item.hidden
        ? 'Name hidden'
        : item.deleted
          ? 'Deleted'
          : `Untitled ${item.type}`)}{' '}
    <span className="text-xs text-muted-foreground">
      {item.type}
      {(item.hidden || item.deleted) && ` · ${item.id}`}
    </span>
  </span>
);

const reasonText = (reason: AccessReason, itemType: string) => {
  switch (reason.via) {
    case 'direct':
      return `Added directly as ${getItemRoleName(itemType, reason.role)}`;
    case 'group':
      return `Group “${reason.groupName}” as ${getSpaceRoleName(reason.role)}`;
    case 'share':
      return [
        `Page share of “${reason.page.name ?? reason.page.id}”`,
        reason.groupName && `to group “${reason.groupName}”`,
        `as ${getSpaceRoleName(reason.role)}`,
        reason.includesEverything
          ? '(including everything below)'
          : reason.includesFolders && '(including pages in folders)',
      ]
        .filter(Boolean)
        .join(' ');
    default:
      return 'Allowed for another reason';
  }
};

const Reasons = ({
  item,
  reasons,
}: {
  item: AccessItem;
  reasons: AccessReason[];
}) => (
  <ul>
    {reasons.map((reason, index) => (
      <li key={index} className="whitespace-normal">
        {reasonText(reason, item.type)}
      </li>
    ))}
  </ul>
);

const DataTable = ({
  columns,
  rows,
  empty,
}: {
  columns: string[];
  rows: { key: string; cells: ReactNode[] }[];
  empty: string;
}) =>
  rows.length ? (
    <Table>
      <TableHeader>
        <TableRow>
          {columns.map((column) => (
            <TableHead key={column}>{column}</TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <TableRow key={row.key}>
            {row.cells.map((cell, index) => (
              <TableCell
                key={index}
                className="align-top whitespace-normal break-words"
              >
                {cell}
              </TableCell>
            ))}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  ) : (
    <p className={muted}>{empty}</p>
  );

const Status = ({
  query,
}: {
  query: { isError: boolean; isPending: boolean };
}) =>
  query.isError ? (
    <p role="alert" className="text-sm text-destructive">
      Could not load this. Check the connection and try again.
    </p>
  ) : query.isPending ? (
    <p role="status" className={muted}>
      Loading…
    </p>
  ) : null;

const Export = ({
  scope,
  report,
  kind,
}: {
  scope: Scope;
  report: 'access' | 'attention' | 'history';
  kind?: AccessChangeKind;
}) => {
  const [state, setState] = useState<'idle' | 'working' | 'failed'>('idle');
  const download = async () => {
    setState('working');
    try {
      const result = await window.colanode.executeQuery({
        type: 'access.monitor',
        ...scope,
        operation: 'export',
        report,
        kind,
      });
      if (result.operation !== 'export') throw new Error('Unexpected result');
      // Reading the text dropped the mark that spreadsheets need for names
      // that are not ASCII.
      const url = URL.createObjectURL(
        new Blob(['\uFEFF', result.csv.replace(/^\uFEFF/, '')], {
          type: 'text/csv;charset=utf-8',
        })
      );
      const link = document.createElement('a');
      link.href = url;
      link.download = `${report === 'history' ? 'access-history' : report === 'access' ? 'current-access' : 'access-to-review'}-${new Date().toISOString().slice(0, 10)}.csv`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setState('idle');
    } catch {
      setState('failed');
    }
  };
  return (
    <div className="flex items-center gap-2">
      {state === 'failed' && (
        <span role="alert" className="text-sm text-destructive">
          Could not export.
        </span>
      )}
      <Button
        variant="outline"
        disabled={state === 'working'}
        onClick={() => void download()}
      >
        {state === 'working' ? 'Preparing…' : 'Export CSV'}
      </Button>
    </div>
  );
};

const GrantTable = ({ items }: { items: AccessGrant[] }) => (
  <DataTable
    columns={['Can open', 'Access', 'Why']}
    empty="Cannot open anything in this workspace."
    rows={items.map((grant) => ({
      key: grant.item.id,
      cells: [
        <ItemName item={grant.item} />,
        getItemRoleName(grant.item.type, grant.role),
        <Reasons item={grant.item} reasons={grant.reasons} />,
      ],
    }))}
  />
);

const People = ({ scope }: { scope: Scope }) => {
  const [selected, setSelected] = useState<string>();
  const [search, setSearch] = useState('');
  const query = useQuery(
    { type: 'access.monitor', ...scope, operation: 'people' },
    options
  );
  const detail = useQuery(
    {
      type: 'access.monitor',
      ...scope,
      operation: 'person',
      userId: selected ?? '',
    },
    { ...options, enabled: !!selected }
  );
  const people = query.data?.operation === 'people' ? query.data.people : [];
  const report =
    detail.data?.operation === 'person' ? detail.data.report : undefined;
  if (selected)
    return (
      <div className="space-y-3">
        <Button variant="outline" onClick={() => setSelected(undefined)}>
          All people
        </Button>
        <Status query={detail} />
        {report && (
          <>
            <div>
              <h4 className="font-semibold">{report.person.name}</h4>
              <p className={muted}>
                {report.person.email} ·{' '}
                {getWorkspaceRoleName(report.person.role)} · Last active{' '}
                {date(report.person.lastActiveAt, 'unknown')}
              </p>
            </div>
            {report.person.canEnter ? (
              <>
                <GrantTable items={report.items} />
                <p className={muted}>
                  Pages inside a space or a shared page follow it and are not
                  listed.
                </p>
              </>
            ) : (
              <p className={muted}>
                {report.person.suspended
                  ? 'This account is suspended. The person cannot open anything until it is resumed.'
                  : 'This person is not an active member of the workspace.'}
              </p>
            )}
          </>
        )}
      </div>
    );
  const wanted = search.trim().toLowerCase();
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Input
          className="max-w-xs"
          aria-label="Search people"
          placeholder="Search by name or email"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        <Export scope={scope} report="access" />
      </div>
      <Status query={query} />
      {query.data && (
        <DataTable
          columns={['Person', 'Role', 'Can create spaces', 'Last active', '']}
          empty="No one matches."
          rows={people
            .filter((person) =>
              `${person.name} ${person.email}`.toLowerCase().includes(wanted)
            )
            .map((person) => ({
              key: person.userId,
              cells: [
                <>
                  <p>{person.name}</p>
                  <p className="text-xs text-muted-foreground">
                    {person.email}
                  </p>
                </>,
                person.suspended
                  ? `${getWorkspaceRoleName(person.role)} (suspended)`
                  : person.canEnter
                    ? getWorkspaceRoleName(person.role)
                    : 'Not active',
                person.canCreateSpaces ? 'Yes' : 'No',
                date(person.lastActiveAt, 'Unknown'),
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setSelected(person.userId)}
                >
                  What they can open
                </Button>,
              ],
            }))}
        />
      )}
    </div>
  );
};

const Items = ({ scope }: { scope: Scope }) => {
  const [selected, setSelected] = useState<string>();
  const [pageId, setPageId] = useState('');
  const query = useQuery(
    { type: 'access.monitor', ...scope, operation: 'items' },
    options
  );
  const detail = useQuery(
    {
      type: 'access.monitor',
      ...scope,
      operation: 'item',
      nodeId: selected ?? '',
    },
    { ...options, enabled: !!selected }
  );
  const report =
    detail.data?.operation === 'item' ? detail.data.report : undefined;
  if (selected)
    return (
      <div className="space-y-3">
        <Button variant="outline" onClick={() => setSelected(undefined)}>
          All spaces and shared pages
        </Button>
        {detail.isError ? (
          <p role="alert" className="text-sm text-destructive">
            No space, chat or page with this ID was found in this workspace.
          </p>
        ) : (
          <Status query={detail} />
        )}
        {report && (
          <>
            <h4 className="font-semibold">
              <ItemName item={report.item} />
            </h4>
            {report.canBecomeAdmin && scope.workspaceId && (
              <BecomeSpaceAdmin
                accountId={scope.accountId}
                workspaceId={scope.workspaceId}
                space={report.item}
                onDone={() => {
                  // The name may be shown from now on, here and in the list.
                  void detail.refetch();
                  void query.refetch();
                }}
              />
            )}
            <DataTable
              columns={['Person', 'Role', 'Access', 'Why']}
              empty="No one can open this."
              rows={report.people.map((entry) => ({
                key: entry.person.userId,
                cells: [
                  <>
                    <p>{entry.person.name}</p>
                    <p className="text-xs text-muted-foreground">
                      {entry.person.email}
                    </p>
                  </>,
                  getWorkspaceRoleName(entry.person.role),
                  getItemRoleName(report.item.type, entry.role),
                  <Reasons item={report.item} reasons={entry.reasons} />,
                ],
              }))}
            />
          </>
        )}
      </div>
    );
  return (
    <div className="space-y-3">
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          // Accept a link to the page as well as its ID.
          const id = pageId
            .match(/[0-9a-z]{26}(?:sp|pg|ct)(?![0-9a-z])/g)
            ?.at(-1);
          setSelected(id ?? pageId.trim());
        }}
      >
        <Input
          className="max-w-md"
          aria-label="Page link or ID"
          placeholder="Any page: paste its link or ID"
          value={pageId}
          onChange={(event) => setPageId(event.target.value)}
        />
        <Button variant="outline" disabled={!pageId.trim()}>
          Check page
        </Button>
      </form>
      <Status query={query} />
      {query.data?.operation === 'items' && (
        <DataTable
          columns={['Space or shared page', '']}
          empty="There are no spaces."
          rows={query.data.items.map((item) => ({
            key: item.id,
            cells: [
              <ItemName item={item} />,
              <Button
                size="sm"
                variant="outline"
                onClick={() => setSelected(item.id)}
              >
                Who can open it
              </Button>,
            ],
          }))}
        />
      )}
    </div>
  );
};

const stateText = (
  entry: AccessHistoryEntry,
  state: AccessState | null
): string => {
  if (!state) return 'none';
  const parts: string[] = [];
  const text = (value: unknown) => (typeof value === 'string' ? value : '');
  const role = getRecordedRoleName(entry, state);
  if (role) parts.push(role);
  if (state.status) parts.push(text(state.status));
  if (state.mode) parts.push(text(state.mode));
  if (state.name) parts.push(`“${text(state.name)}”`);
  if (state.allowed || state.allowWorkspaceCreation)
    parts.push('may create workspaces');
  if (state.includesEverything) parts.push('including everything below');
  else if (state.includesFolders) parts.push('including pages in folders');
  if (state.scopes && typeof state.scopes === 'object') {
    const scopes = Object.values(state.scopes);
    parts.push(
      `${scopes.length} space${scopes.length === 1 ? '' : 's'}, ${scopes.filter((scope) => scope === 'write').length} with write`
    );
  }
  if (state.allowSpaceCreation) parts.push('may create spaces');
  if (typeof state.ipRestriction === 'boolean')
    parts.push(state.ipRestriction ? 'on' : 'off');
  if (state.ranges === 'changed') parts.push('other addresses');
  if (state.claimed === false) parts.push('not claimed yet');
  if (Array.isArray(state.spaceIds))
    parts.push(
      `${state.spaceIds.length} space${state.spaceIds.length === 1 ? '' : 's'}`
    );
  if ('agentAccess' in state)
    parts.push(
      `Agents ${state.agentAccess ? 'allowed' : 'off'}`,
      !state.spaceCreationAdminsOnly
        ? 'members create spaces'
        : state.spaceCreationSelected
          ? 'administrators and chosen people create spaces'
          : 'only administrators create spaces'
    );
  if (state.downloads)
    parts.push(
      state.downloads === 'admins'
        ? 'only space admins download'
        : state.downloads === 'editors'
          ? 'editors and space admins download'
          : 'everyone who can see a file downloads it'
    );
  if (state.parentId) parts.push(`in ${text(state.parentId)}`);
  if (state.expiresAt) parts.push(`until ${date(text(state.expiresAt), '')}`);
  return parts.join(', ') || 'allowed';
};

const actorText = ({ actor }: AccessHistoryEntry) => {
  const name = actor.name ?? actor.accountId;
  switch (actor.type) {
    case 'account':
      return name;
    case 'agent_key':
      return `Agent key “${actor.keyName ?? actor.keyId}” of ${name}`;
    case 'management_key':
      return `Management key “${actor.keyName ?? actor.keyId}” of ${name}`;
    case 'server':
      return `Server (${actor.source})${name ? ` for ${name}` : ''}`;
    default:
      return 'Not identified';
  }
};

const HistoryTable = ({
  entries,
  showWorkspace,
}: {
  entries: AccessHistoryEntry[];
  showWorkspace: boolean;
}) => (
  <DataTable
    columns={['When', 'Changed by', 'What', 'About', 'Before → After']}
    empty="No changes."
    rows={entries.map((entry) => ({
      key: entry.id,
      cells: [
        date(entry.occurredAt, ''),
        actorText(entry),
        <>
          <p>{kindLabels[entry.kind]}</p>
          <p className="text-xs text-muted-foreground">
            {entry.action}
            {showWorkspace &&
              entry.workspace &&
              ` · ${entry.workspace.name ?? entry.workspace.id}`}
          </p>
        </>,
        <>
          {entry.subject && (
            <p>
              {entry.subject.type === 'group' && 'Group '}
              {entry.subject.name ?? entry.subject.id}
            </p>
          )}
          {entry.target && entry.target.type !== 'workspace' && (
            <ItemName item={entry.target} />
          )}
          {entry.reason && (
            <p className="whitespace-pre-wrap break-words text-xs text-muted-foreground">
              {entry.reason.text === null
                ? 'Reason given'
                : `Reason: ${entry.reason.text}`}
            </p>
          )}
        </>,
        `${stateText(entry, entry.before)} → ${stateText(entry, entry.after)}`,
      ],
    }))}
  />
);

const History = ({ scope }: { scope: Scope }) => {
  const [kind, setKind] = useState<AccessChangeKind>();
  const [before, setBefore] = useState<string>();
  const query = useQuery(
    { type: 'access.monitor', ...scope, operation: 'history', kind, before },
    options
  );
  const page =
    query.data?.operation === 'history' ? query.data.page : undefined;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <select
          className={selectClass}
          aria-label="Kind of change"
          value={kind ?? ''}
          onChange={(event) => {
            setBefore(undefined);
            setKind((event.target.value || undefined) as typeof kind);
          }}
        >
          <option value="">All changes</option>
          {accessChangeKinds.map((value) => (
            <option key={value} value={value}>
              {kindLabels[value]}
            </option>
          ))}
        </select>
        <Export scope={scope} report="history" kind={kind} />
      </div>
      <Status query={query} />
      {page && (
        <>
          <p className={muted}>
            Recorded since {date(page.recordedSince, '')}. Entries are kept for{' '}
            {page.retentionDays} days and cannot be edited.
          </p>
          <HistoryTable
            entries={page.entries}
            showWorkspace={!scope.workspaceId}
          />
          <div className="flex gap-2">
            {before && (
              <Button variant="outline" onClick={() => setBefore(undefined)}>
                Latest
              </Button>
            )}
            {page.nextBefore && (
              <Button
                variant="outline"
                onClick={() => setBefore(page.nextBefore!)}
              >
                Older
              </Button>
            )}
          </div>
        </>
      )}
    </div>
  );
};

const Unused = ({ days }: { days: number }) => (
  <Badge variant="destructive">Not used in {days} days</Badge>
);

const Attention = ({ scope }: { scope: Scope }) => {
  const query = useQuery(
    { type: 'access.monitor', ...scope, operation: 'attention' },
    options
  );
  const report =
    query.data?.operation === 'attention' ? query.data.report : undefined;
  if (!report) return <Status query={query} />;
  const heading = (title: string, count: number) => (
    <h4 className="font-semibold">
      {title} <span className="text-muted-foreground">({count})</span>
    </h4>
  );
  return (
    <div className="space-y-6">
      <div className="flex justify-end">
        <Export scope={scope} report="attention" />
      </div>
      {scope.workspaceId && (
        <div className="space-y-3">
          {heading('What guests can open', report.guests.length)}
          {report.guests.length === 0 && (
            <p className={muted}>There are no guests.</p>
          )}
          {report.guests.map(({ person, items }) => (
            <div key={person.userId} className="rounded border p-3">
              <p className="font-medium">
                {person.name} <span className={muted}>{person.email}</span>
              </p>
              <GrantTable items={items} />
            </div>
          ))}
        </div>
      )}
      <div className="space-y-2">
        {heading(
          scope.workspaceId ? 'Owners and administrators' : 'Server operators',
          report.admins.length
        )}
        <DataTable
          columns={['Person', 'Role', 'Last active']}
          empty="None."
          rows={report.admins.map((admin) => ({
            key: admin.accountId,
            cells: [
              `${admin.name} (${admin.email})`,
              admin.role === 'operator'
                ? 'Server operator'
                : getWorkspaceRoleName(admin.role),
              <>
                {date(admin.lastActiveAt, 'No signed-in device')}{' '}
                {admin.unused && <Unused days={report.unusedDays} />}
              </>,
            ],
          }))}
        />
      </div>
      {scope.workspaceId && (
        <div className="space-y-2">
          {heading(
            'Spaces with one active Space admin or none',
            report.spacesWithFewAdmins.length
          )}
          <p className={muted}>
            If the only Space admin leaves, the space has nobody who looks after
            its access. Ask them to add another Space admin.
          </p>
          <DataTable
            columns={['Space', 'Active Space admin']}
            empty="None."
            rows={report.spacesWithFewAdmins.map(({ space, admin }) => ({
              key: space.id,
              cells: [
                <ItemName item={space} />,
                admin ? (
                  `${admin.name} (${admin.email})`
                ) : (
                  <Badge variant="destructive">No active Space admin</Badge>
                ),
              ],
            }))}
          />
        </div>
      )}
      <div className="space-y-2">
        {heading(
          scope.workspaceId ? 'Working keys' : 'Keys for the whole server',
          report.keys.length
        )}
        <DataTable
          columns={['Key', 'Belongs to', 'Last used', 'Expires']}
          empty="None."
          rows={report.keys.map((key) => ({
            key: key.id,
            cells: [
              `${key.name} (${key.type === 'agent_key' ? 'Agent' : 'management'})`,
              key.accountName,
              <>
                {date(key.lastUsedAt, 'Never')}{' '}
                {key.unused && <Unused days={report.unusedDays} />}
              </>,
              date(key.expiresAt, ''),
            ],
          }))}
        />
      </div>
      {scope.workspaceId && (
        <div className="space-y-2">
          {heading('Page shares without an end date', report.openShares.length)}
          <p className={muted}>
            Page shares have no end date. They stay until someone removes them.
          </p>
          <DataTable
            columns={['Page', 'Shared with', 'Access']}
            empty="None."
            rows={report.openShares.map((share) => ({
              key: `${share.page.id}:${share.subject.id}`,
              cells: [
                <ItemName item={share.page} />,
                `${share.subject.type === 'group' ? 'Group ' : ''}${share.subject.name}`,
                `${getSpaceRoleName(share.role)}${share.includesEverything ? ', including everything below' : share.includesFolders ? ', including pages in folders' : ''}`,
              ],
            }))}
          />
        </div>
      )}
      <div className="space-y-2">
        {heading(
          `Given strong access in the last ${report.recentDays} days`,
          report.recentStrong.length
        )}
        <HistoryTable
          entries={report.recentStrong}
          showWorkspace={!scope.workspaceId}
        />
      </div>
    </div>
  );
};

/**
 * Who can open what, and who changed it. With a workspace, for its owner and
 * administrators. Without one, for server operators.
 */
export const AccessMonitor = ({
  accountId,
  workspaceId,
}: {
  accountId: string;
  workspaceId?: string;
}) => {
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState<string>();
  const administration = !workspaceId;
  const scope: Scope = {
    accountId,
    administration,
    workspaceId: workspaceId ?? chosen,
  };
  const workspaces = useQuery(
    {
      type: 'access.monitor',
      accountId,
      administration: true,
      operation: 'workspaces',
    },
    { ...options, enabled: open && administration }
  );
  const names =
    workspaces.data?.operation === 'workspaces'
      ? workspaces.data.workspaces.map(({ name }) => name)
      : [];
  return (
    <section className="space-y-4">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="text-xl font-semibold">Access review</h3>
          <p className={muted}>
            See who can open what and why, and who changed it. Names of spaces
            and pages that you cannot open stay hidden.
          </p>
        </div>
        <Button variant="outline" onClick={() => setOpen(!open)}>
          {open ? 'Close' : 'Review access'}
        </Button>
      </div>
      {open && administration && (
        <select
          className={selectClass}
          aria-label="Workspace"
          value={chosen ?? ''}
          onChange={(event) => setChosen(event.target.value || undefined)}
        >
          <option value="">Whole server</option>
          {workspaces.data?.operation === 'workspaces' &&
            workspaces.data.workspaces.map((workspace) => (
              <option key={workspace.id} value={workspace.id}>
                {workspace.name}
                {names.filter((name) => name === workspace.name).length > 1 &&
                  ` (${workspace.id})`}
              </option>
            ))}
        </select>
      )}
      {open && (
        <Tabs key={scope.workspaceId ?? ''} defaultValue="attention">
          <TabsList>
            <TabsTrigger value="attention">Worth checking</TabsTrigger>
            {scope.workspaceId && (
              <>
                <TabsTrigger value="people">People</TabsTrigger>
                <TabsTrigger value="items">Spaces and pages</TabsTrigger>
              </>
            )}
            <TabsTrigger value="history">History</TabsTrigger>
          </TabsList>
          <TabsContent value="attention">
            <Attention scope={scope} />
          </TabsContent>
          {scope.workspaceId && (
            <>
              <TabsContent value="people">
                <People scope={scope} />
              </TabsContent>
              <TabsContent value="items">
                <Items scope={scope} />
              </TabsContent>
            </>
          )}
          <TabsContent value="history">
            <History scope={scope} />
          </TabsContent>
        </Tabs>
      )}
    </section>
  );
};
