import { GoogleOAuthProvider, useGoogleLogin } from '@react-oauth/google';
import { useState } from 'react';

import type {
  IpRange,
  IpRestrictionAction,
  IpRestrictionObstacle,
  IpRestrictionPreview,
  IpRestrictionSettings as Settings,
  IpRestrictionState,
} from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import { Checkbox } from '@colanode/ui/components/ui/checkbox';
import { Input } from '@colanode/ui/components/ui/input';
import { useApp } from '@colanode/ui/contexts/app';
import { useServer } from '@colanode/ui/contexts/server';
import { useMutation } from '@colanode/ui/hooks/use-mutation';
import { useQuery } from '@colanode/ui/hooks/use-query';

type Draft = IpRestrictionState & { version: number };
type Proof = { currentPassword?: string; googleCode?: string };

const muted = 'text-sm text-muted-foreground';

const actionLabels: Record<IpRestrictionAction, string> = {
  changed: 'Changed',
  confirmed: 'Kept',
  expired: 'Not confirmed in time, so the previous settings returned',
  undone: 'Undone',
  suspended: 'Turned off by the server configuration',
  resumed: 'No longer turned off by the server configuration',
};

const isPrivateAddress = (address: string | null): boolean =>
  /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|f[cd]|fe[89ab]|::1$)/i.test(
    address ?? ''
  );

const Obstacle = ({ code, address }: IpRestrictionObstacle) => (
  <div role="alert" className="space-y-1 rounded-md border p-3 text-sm">
    <p className="font-medium">The restriction cannot be turned on yet</p>
    {code === 'proxies-not-configured' && (
      <p>
        The server configuration does not say which proxies are in front of the
        server, so it cannot rely on the addresses it sees. Set{' '}
        <code>trustedProxies</code> to the addresses of your proxies, or to{' '}
        <code>&quot;direct&quot;</code> if there are none, and restart the
        server.
      </p>
    )}
    {code === 'unlisted-proxy' && (
      <p>
        Your request came through a proxy at {address} that is not listed. If it
        is yours, add this address to <code>trustedProxies</code> in the server
        configuration and restart the server.
      </p>
    )}
    {code === 'hidden-address' && (
      <p>
        The server sees you as {address}. That is a proxy or the server&apos;s
        own container network, not you. Open this page through the public
        address of the server, and make sure that the proxy passes on the
        address of the visitor.
      </p>
    )}
    {code === 'unreadable-address' && (
      <p>The server cannot read your IP address from your request.</p>
    )}
  </div>
);

const RangesEditor = ({
  ranges,
  address,
  disabled,
  onChange,
}: {
  ranges: IpRange[];
  address: string | null;
  disabled: boolean;
  onChange: (ranges: IpRange[]) => void;
}) => {
  const change = (index: number, next: Partial<IpRange>) =>
    onChange(
      ranges.map((range, at) => (at === index ? { ...range, ...next } : range))
    );
  return (
    <fieldset className="space-y-2" disabled={disabled}>
      <legend className="text-sm font-semibold">Allowed addresses</legend>
      {ranges.length === 0 && <p className={muted}>None yet.</p>}
      {ranges.map((range, index) => (
        <div key={index} className="flex flex-wrap gap-2 sm:flex-nowrap">
          <Input
            aria-label={`Name ${index + 1}`}
            placeholder="Name, such as Office"
            maxLength={100}
            value={range.name}
            onChange={(event) => change(index, { name: event.target.value })}
          />
          <Input
            aria-label={`Address or range ${index + 1}`}
            placeholder="192.0.2.0/24"
            maxLength={64}
            className="font-mono"
            value={range.cidr}
            onChange={(event) => change(index, { cidr: event.target.value })}
          />
          <Button
            type="button"
            variant="outline"
            aria-label={`Remove ${range.name || range.cidr || `row ${index + 1}`}`}
            onClick={() => onChange(ranges.filter((_, at) => at !== index))}
          >
            Remove
          </Button>
        </div>
      ))}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          onClick={() => onChange([...ranges, { name: '', cidr: '' }])}
        >
          Add addresses
        </Button>
        {address && !ranges.some(({ cidr }) => cidr === address) && (
          <Button
            type="button"
            variant="outline"
            onClick={() => onChange([...ranges, { name: '', cidr: address }])}
          >
            Add your address
          </Button>
        )}
      </div>
    </fieldset>
  );
};

const Preview = ({ preview }: { preview: IpRestrictionPreview }) => (
  <div className="space-y-2 text-sm">
    {preview.devices === 0 ? (
      <p>
        No device that was used in the last {preview.days} days would be
        refused.
      </p>
    ) : (
      <>
        <p>
          {preview.devices === 1 ? '1 device' : `${preview.devices} devices`} of{' '}
          {preview.people === 1 ? '1 person' : `${preview.people} people`}, used
          in the last {preview.days} days, would be refused at the last known
          address:
        </p>
        <ul className="max-h-60 space-y-1 overflow-y-auto">
          {preview.blockedDevices.map((device, index) => (
            <li key={index}>
              {device.name} ({device.email}) ·{' '}
              {device.platform ?? 'Unknown device'} ·{' '}
              {device.address ?? 'unknown address'} ·{' '}
              {new Date(device.lastUsedAt).toLocaleString()}
            </li>
          ))}
        </ul>
        {preview.devices > preview.blockedDevices.length && (
          <p className={muted}>
            Only the {preview.blockedDevices.length} used last are listed.
          </p>
        )}
      </>
    )}
    {preview.blockedKeys.length > 0 && (
      <>
        <p>These keys would stop working:</p>
        <ul className="max-h-60 space-y-1 overflow-y-auto">
          {preview.blockedKeys.map((key) => (
            <li key={key.id}>
              {key.name} (
              {key.kind === 'agent' ? 'Agent key' : 'management key'},{' '}
              {key.owner}) · {key.address}
            </li>
          ))}
        </ul>
      </>
    )}
    {preview.unknownKeys > 0 && (
      <p>
        {preview.unknownKeys === 1
          ? 'The address of 1 key is not known yet.'
          : `The addresses of ${preview.unknownKeys} keys are not known yet.`}{' '}
        Make sure that the machines using Agent and management keys are in the
        list.
      </p>
    )}
  </div>
);

const GoogleProof = ({
  disabled,
  label,
  onProof,
}: {
  disabled: boolean;
  label: string;
  onProof: (proof: Proof) => void;
}) => {
  const login = useGoogleLogin({
    flow: 'auth-code',
    onSuccess: ({ code }) => onProof({ googleCode: code }),
  });
  return (
    <Button type="button" disabled={disabled} onClick={() => login()}>
      {label} with Google
    </Button>
  );
};

const ProofForm = ({
  verification,
  disabled,
  label,
  onProof,
}: {
  verification: Settings['verification'];
  disabled: boolean;
  label: string;
  onProof: (proof: Proof) => void;
}) => {
  const isWeb = useApp().type === 'web';
  const google = useServer().attributes?.account?.google;
  const [password, setPassword] = useState('');
  if (verification.password)
    return (
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          onProof({ currentPassword: password });
          setPassword('');
        }}
      >
        <label className="space-y-1.5 text-sm">
          <span>Your current password</span>
          <Input
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        </label>
        <Button type="submit" disabled={disabled || !password}>
          {label}
        </Button>
      </form>
    );
  if (verification.google && isWeb && google?.enabled && google.clientId)
    return (
      <GoogleOAuthProvider clientId={google.clientId}>
        <GoogleProof disabled={disabled} label={label} onProof={onProof} />
      </GoogleOAuthProvider>
    );
  return (
    <p role="alert" className="text-sm">
      {verification.google
        ? 'You sign in with Google. Open this page in a browser to confirm that it is you.'
        : 'Set a password for your account first. It is needed to confirm that it is you.'}
    </p>
  );
};

const Review = ({
  accountId,
  draft,
  settings,
  isPending,
  onSave,
  onCancel,
}: {
  accountId: string;
  draft: Draft;
  settings: Settings;
  isPending: boolean;
  onSave: (proof: Proof) => void;
  onCancel: () => void;
}) => {
  const query = useQuery(
    { type: 'ip-restriction.preview', accountId, ranges: draft.ranges },
    { retry: false, staleTime: 0, gcTime: 0 }
  );
  const preview = query.data;
  const problem = query.isError
    ? query.error.message
    : (preview?.problem ??
      (preview && draft.enabled && !preview.includesYou
        ? `Your own address, ${preview.address}, is not in the list. You would shut yourself out.`
        : undefined));
  return (
    <div className="space-y-3 rounded-md border p-3">
      <p className="font-medium">
        {draft.enabled
          ? settings.enabled
            ? 'Save these addresses?'
            : 'Turn on the restriction?'
          : settings.enabled
            ? 'Turn off the restriction?'
            : 'Save these addresses without turning the restriction on?'}
      </p>
      {query.isFetching ? (
        <p role="status" className="text-sm">
          Checking…
        </p>
      ) : problem ? (
        <p role="alert" className="text-sm text-destructive">
          {problem}
        </p>
      ) : (
        preview && (
          <>
            {draft.enabled && (
              <>
                <Preview preview={preview} />
                {settings.sharedAddress && (
                  <p role="alert" className="text-sm">
                    Everyone who used the server lately seems to come from{' '}
                    {settings.sharedAddress}. If they do not share one network,
                    a proxy hides their addresses, and this list would let in
                    everyone or no one.
                  </p>
                )}
                <p className={muted}>
                  The settings apply at once. If you turn the restriction on or
                  remove addresses, you have 10 minutes to select Keep.
                  Otherwise the previous settings return.
                </p>
              </>
            )}
            <ProofForm
              verification={settings.verification}
              disabled={isPending}
              label={
                draft.enabled === settings.enabled
                  ? 'Save'
                  : draft.enabled
                    ? 'Turn on'
                    : 'Turn off'
              }
              onProof={onSave}
            />
          </>
        )
      )}
      <Button variant="outline" disabled={isPending} onClick={onCancel}>
        Back
      </Button>
    </div>
  );
};

const describe = (state: IpRestrictionState) =>
  `${state.enabled ? 'On' : 'Off'}, ${
    state.ranges.length === 0
      ? 'no addresses'
      : state.ranges
          .map(({ name, cidr }) => (name ? `${name} (${cidr})` : cidr))
          .join(', ')
  }`;

const History = ({
  settings,
  before,
  onPage,
}: {
  settings: Settings;
  before?: number;
  onPage: (before?: number) => void;
}) => (
  <div className="space-y-2 border-t pt-4">
    <h4 className="font-semibold">IP restriction history</h4>
    {settings.history.length === 0 && (
      <p className={muted}>No changes recorded.</p>
    )}
    {settings.history.map((entry) => (
      <div key={entry.sequence} className="space-y-1 border-b py-2 text-sm">
        <div className="flex flex-wrap justify-between gap-2">
          <span className="font-medium">{actionLabels[entry.action]}</span>
          <span>
            {entry.actorName ?? entry.actorId ?? 'Server'} ·{' '}
            {new Date(entry.changedAt).toLocaleString()}
          </span>
        </div>
        {entry.action !== 'confirmed' && (
          <p className="break-words text-muted-foreground">
            {describe(entry.previous)} → {describe(entry.next)}
          </p>
        )}
      </div>
    ))}
    <div className="flex gap-2">
      {before && (
        <Button variant="outline" onClick={() => onPage(undefined)}>
          First page
        </Button>
      )}
      {settings.nextCursor && (
        <Button
          variant="outline"
          onClick={() => onPage(settings.nextCursor ?? undefined)}
        >
          Next page
        </Button>
      )}
    </div>
  </div>
);

export const IpRestrictionSettings = ({ accountId }: { accountId: string }) => {
  const [before, setBefore] = useState<number>();
  const [draft, setDraft] = useState<Draft>();
  const [isReviewing, setIsReviewing] = useState(false);
  const [notice, setNotice] = useState<string>();
  const [error, setError] = useState<string>();
  const { mutate, isPending } = useMutation();
  const query = useQuery(
    { type: 'ip-restriction.get', accountId, ...(before && { before }) },
    {
      retry: false,
      placeholderData: (previous) => previous,
      refetchInterval: ({ state }) => (state.data?.confirmBy ? 5000 : 30_000),
    }
  );
  const settings = query.data;
  const isStale = !!draft && !!settings && draft.version !== settings.version;
  const shown = draft && !isStale ? draft : settings;
  const isWaiting = !!settings?.confirmBy;

  const change = (next: Partial<IpRestrictionState>) => {
    if (!settings || !shown) return;
    setDraft({
      enabled: shown.enabled,
      ranges: shown.ranges,
      version: settings.version,
      ...next,
    });
    setNotice(undefined);
    setError(undefined);
  };
  const reset = () => {
    setDraft(undefined);
    setIsReviewing(false);
  };
  const report = (message?: string) => {
    setNotice(message);
    setError(undefined);
    setBefore(undefined);
    void query.refetch();
  };
  const onError = ({ message }: { message: string }) => {
    setError(message);
    setNotice(undefined);
    void query.refetch();
  };
  const finish = (keep: boolean) =>
    settings &&
    void mutate({
      input: {
        type: 'ip-restriction.finish',
        accountId,
        keep,
        expectedVersion: settings.version,
      },
      onSuccess: () =>
        report(
          keep ? 'The new settings stay.' : 'The previous settings are back.'
        ),
      onError,
    });

  return (
    <section className="space-y-4 border-b pb-6" aria-label="IP restriction">
      <h3 className="text-xl font-semibold">IP restriction</h3>
      <div className={`space-y-2 ${muted}`}>
        <p>
          Only the addresses in this list can use the server: signing in,
          syncing, attachments, Agent keys and management keys. This also
          applies to bridges and import tools, so add the machines that run
          them.
        </p>
        <p>
          It does not cover the files of the web app itself or data that is
          already stored on a device. Update desktop apps before you turn it on.
          Older versions do not explain why they are refused.
        </p>
      </div>
      {query.isError && (
        <p role="alert">Could not load the IP restriction settings.</p>
      )}
      {settings && shown && (
        <>
          <p>
            The restriction is{' '}
            <span className="font-medium">
              {settings.enabled && !settings.suspended ? 'on' : 'off'}
            </span>
            .
          </p>
          {settings.suspended && (
            <p role="alert" className="rounded-md border p-3 text-sm">
              The server configuration turns the restriction off, whatever is
              set here. Remove <code>ipRestriction</code> from the server
              configuration and restart the server to use these settings.
            </p>
          )}
          <p>
            Your address, as the server sees it:{' '}
            <span className="font-mono font-medium">
              {settings.address ?? 'unknown'}
            </span>
            {!isPrivateAddress(settings.address) && (
              <span className={`block ${muted}`}>
                Check that this is the public address of your network.
              </span>
            )}
          </p>
          {isPrivateAddress(settings.address) && !settings.obstacle && (
            <p role="status" className="rounded-md border p-3 text-sm">
              This is a private address. That is right only if you reach the
              server over a local network or a VPN. Otherwise it belongs to a
              proxy or a container network that hides who is asking: everyone
              would look the same, and adding it would let everyone in.
            </p>
          )}
          {settings.obstacle && <Obstacle {...settings.obstacle} />}
          {settings.waitingServers > 0 && (
            <p role="status" className="text-sm">
              {settings.waitingServers === 1
                ? '1 server has'
                : `${settings.waitingServers} servers have`}{' '}
              not applied the current settings yet.
            </p>
          )}
          {isWaiting && settings.previous ? (
            <div className="space-y-3 rounded-md border border-orange-700 p-3">
              <p role="status" className="font-medium">
                Keep the new settings? Without an answer, the previous ones
                return at{' '}
                {new Date(
                  query.dataUpdatedAt + (settings.confirmInMs ?? 0)
                ).toLocaleTimeString()}
                .
              </p>
              <p className="break-words text-sm">
                New: {describe(settings)}
                <br />
                Previous: {describe(settings.previous)}
              </p>
              <p className={muted}>
                Keep first opens a new connection from this device, to check
                that it still gets in.
              </p>
              <div className="flex flex-wrap gap-2">
                <Button disabled={isPending} onClick={() => finish(true)}>
                  Keep
                </Button>
                <Button
                  variant="outline"
                  disabled={isPending}
                  onClick={() => finish(false)}
                >
                  Undo
                </Button>
              </div>
            </div>
          ) : (
            <>
              <RangesEditor
                ranges={shown.ranges}
                address={settings.address}
                disabled={isPending || isReviewing}
                onChange={(ranges) => change({ ranges })}
              />
              <label className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={shown.enabled}
                  disabled={
                    isPending ||
                    isReviewing ||
                    // Turning it off must always be possible.
                    (!shown.enabled && !!settings.obstacle)
                  }
                  onCheckedChange={(checked) =>
                    change({ enabled: checked === true })
                  }
                />
                Refuse all other addresses
              </label>
              {isReviewing && draft && !isStale ? (
                <Review
                  accountId={accountId}
                  draft={draft}
                  settings={settings}
                  isPending={isPending}
                  onCancel={() => {
                    setIsReviewing(false);
                    setError(undefined);
                  }}
                  onSave={(proof) => {
                    setError(undefined);
                    void mutate({
                      input: {
                        type: 'ip-restriction.change',
                        accountId,
                        enabled: draft.enabled,
                        ranges: draft.ranges,
                        expectedVersion: draft.version,
                        ...proof,
                      },
                      onSuccess: ({ confirmBy }) => {
                        reset();
                        report(confirmBy ? undefined : 'Saved.');
                      },
                      onError,
                    });
                  }}
                />
              ) : (
                <div className="flex flex-wrap gap-2">
                  <Button
                    disabled={!draft || isStale || isPending}
                    onClick={() => {
                      setIsReviewing(true);
                      setNotice(undefined);
                    }}
                  >
                    Review change
                  </Button>
                  {draft && (
                    <Button variant="outline" onClick={reset}>
                      Discard
                    </Button>
                  )}
                </div>
              )}
              {isStale && (
                <p role="alert" className="text-sm">
                  These settings changed. Discard your changes and start again
                  from the current ones.
                </p>
              )}
            </>
          )}
          {notice && (
            <p role="status" className="text-sm">
              {notice}
            </p>
          )}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <History settings={settings} before={before} onPage={setBefore} />
        </>
      )}
    </section>
  );
};
