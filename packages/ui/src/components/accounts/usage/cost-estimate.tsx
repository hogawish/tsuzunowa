import { useState } from 'react';

import {
  cloudPriceItems,
  estimateCloudCost,
  type CloudEstimateInput,
  type CloudEstimateRow,
  type CloudPriceItem,
  type UsageOverview,
} from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import { Input } from '@colanode/ui/components/ui/input';
import { useMetadata } from '@colanode/ui/hooks/use-metadata';

const gb = 1024 ** 3;
const round = (value: number) => Number(value.toPrecision(3));

/** Typed values, kept as text so that a half-typed number survives. */
type Edits = { plan?: string; values: Record<string, string> };

type Field = {
  key: string;
  label: string;
  initial: number;
  note?: string;
};

const rowLabels: Record<CloudEstimateRow['id'], string> = {
  appServer: 'Application server',
  databaseServer: 'Database server',
  databaseStorage: 'Database storage',
  objectStorage: 'Attachment storage',
  backups: 'Backups',
  egress: 'Traffic out',
  repeatSyncs: 'Repeat syncs after a device is cleared',
  storageRequests: 'Storage requests',
};

const priceLabels: Record<CloudPriceItem, string> = {
  appServerLow: 'Application server, low',
  appServerHigh: 'Application server, high',
  databaseServerLow: 'Database server, low',
  databaseServerHigh: 'Database server, high',
  databaseStorage: 'Database storage',
  databaseBackup: 'Database backup',
  objectStorage: 'Attachment storage',
  egress: 'Traffic out',
  storageRequests: 'Storage requests',
};

const buildFields = (overview: UsageOverview, planned?: number): Field[] => {
  const { current, recentTraffic, growth, database, activeAccounts } = overview;
  const measured = growth.month ?? growth.week;
  const users = Math.max(1, activeAccounts);
  const devices = planned ?? users;
  const traffic =
    recentTraffic && recentTraffic.days >= 1 ? recentTraffic : null;
  const growthNote = measured
    ? `Recorded over ${round(measured.days)} days`
    : 'Not enough history yet';
  return [
    {
      key: 'attachmentsGb',
      label: 'Attachments, GB',
      initial: current ? round(current.fileBytes / gb) : 0,
      note: current ? 'Recorded' : 'Not recorded yet. Enter an amount',
    },
    {
      key: 'databaseGb',
      label: 'Database, GB',
      initial: round(database.bytes / gb),
      note: 'Measured now, indexes included',
    },
    {
      key: 'egressGbPerMonth',
      label: 'Traffic out, GB a month',
      initial: traffic
        ? round((traffic.txBytes / traffic.days) * (30 / gb))
        : 0,
      note: traffic
        ? `Recorded over ${round(traffic.days)} days`
        : 'Not recorded yet. Enter an amount',
    },
    {
      key: 'attachmentGrowthGbPerMonth',
      label: 'Attachment growth, GB a month',
      initial: measured
        ? round(Math.max(0, (measured.attachmentBytesPerDay * 30) / gb))
        : 0,
      note: growthNote,
    },
    {
      key: 'databaseGrowthGbPerMonth',
      label: 'Database growth, GB a month',
      initial: measured
        ? round(Math.max(0, (measured.databaseBytesPerDay * 30) / gb))
        : 0,
      note: growthNote,
    },
    {
      key: 'currentUsers',
      label: 'People now',
      initial: users,
      note: 'Active accounts',
    },
    {
      key: 'plannedUsers',
      label: 'People planned',
      initial: users,
      note: 'Scales traffic and growth',
    },
    { key: 'monthsAhead', label: 'Months from now', initial: 12 },
    {
      key: 'databaseBackupCopies',
      label: 'Database backups kept',
      initial: 7,
      note: 'Full copies',
    },
    {
      key: 'attachmentBackupCopies',
      label: 'Attachment backups kept',
      initial: 1,
      note: 'Full copies',
    },
    {
      key: 'firstSyncGbPerDevice',
      label: 'First sync, GB per device',
      initial: current ? round((current.historyBytes * 1.35) / gb) : 0,
      note: current
        ? 'All recorded history. Less if people see only part of it'
        : 'Not recorded yet. Enter an amount',
    },
    {
      key: 'devices',
      label: 'Devices',
      initial: devices,
      note: 'One per person planned',
    },
    {
      key: 'repeatSyncsPerMonth',
      label: 'Devices cleared a month',
      initial: Math.ceil(devices / 10),
      note: 'Assumed one in ten',
    },
    {
      key: 'yenPerDollar',
      label: 'Yen per US dollar',
      initial: 0,
      note: 'Enter a rate to see yen',
    },
  ];
};

const allowances = [
  {
    key: 'databaseHeadroomPercent',
    label: 'Write-ahead log and free space',
    unit: '% of the database',
    initial: [20, 100],
  },
  {
    key: 'egressOverheadPercent',
    label: 'App files and protocol overhead',
    unit: '% of traffic out',
    initial: [5, 25],
  },
  {
    key: 'storageRequestsMillions',
    label: 'Storage requests',
    unit: 'million a month, all at the write price',
    initial: [0.1, 2],
  },
] as const;

export const CostEstimate = ({
  accountId,
  overview,
}: {
  accountId: string;
  overview: UsageOverview;
}) => {
  const [saved, setSaved] = useMetadata<Edits>(
    accountId,
    'server.usage.estimate'
  );
  const [draft, setDraft] = useState<Edits>();
  const edits = draft ?? saved ?? { values: {} };
  const change = (next: Edits) => {
    setDraft(next);
    setSaved(next);
  };
  const edit = (key: string, value: string) => {
    const values = { ...edits.values, [key]: value };
    if (!value.trim()) delete values[key];
    change({ ...edits, values });
  };
  const number = (key: string, initial: number) => {
    const value = Number(edits.values[key]);
    return edits.values[key] && Number.isFinite(value) && value >= 0
      ? value
      : initial;
  };
  const field = (key: string, initial: number, label: string) => (
    <Input
      aria-label={label}
      type="number"
      min={0}
      step="any"
      className="h-8 min-w-20"
      value={edits.values[key] ?? ''}
      placeholder={String(initial)}
      onChange={(event) => edit(key, event.target.value)}
    />
  );

  const fields = buildFields(
    overview,
    Number(edits.values.plannedUsers) || undefined
  );
  const values = Object.fromEntries(
    fields.map((item) => [item.key, number(item.key, item.initial)])
  );
  const pair = (item: (typeof allowances)[number]): [number, number] => [
    number(item.key + '.low', item.initial[0]),
    number(item.key + '.high', item.initial[1]),
  ];
  const input = {
    ...values,
    ...Object.fromEntries(allowances.map((item) => [item.key, pair(item)])),
  } as CloudEstimateInput;
  const priceKey = (plan: string, item: string) => `price.${plan}.${item}`;
  const estimates = overview.plans.map((plan) => ({
    plan,
    result: estimateCloudCost(
      {
        ...plan,
        prices: Object.fromEntries(
          cloudPriceItems.map((item) => [
            item,
            {
              ...plan.prices[item],
              usd: number(priceKey(plan.id, item), plan.prices[item].usd),
            },
          ])
        ) as typeof plan.prices,
      },
      input
    ),
  }));
  const selected =
    estimates.find(({ plan }) => plan.id === edits.plan) ?? estimates[0];
  const yen = values.yenPerDollar ?? 0;
  const money = (usd: number) =>
    (yen > 0 ? usd * yen : usd).toLocaleString('en-US', {
      style: 'currency',
      currency: yen > 0 ? 'JPY' : 'USD',
      maximumFractionDigits: yen <= 0 && usd > 0 && usd < 10 ? 2 : 0,
    });
  const between = (low: number, high: number) =>
    money(low) === money(high) ? money(low) : `${money(low)} – ${money(high)}`;
  const missing = fields.filter(
    (item) =>
      item.note?.startsWith('Not recorded yet') && !edits.values[item.key]
  );
  if (!selected) return null;
  const { plan, result } = selected;

  return (
    <section className="space-y-4" aria-label="Cloud cost estimate">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h4 className="font-semibold">Cloud cost estimate</h4>
          <p className="text-sm text-muted-foreground">
            List prices a month, {input.monthsAhead} months from now. Your
            entries stay on this device.
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          disabled={!Object.keys(edits.values).length}
          onClick={() => change({ plan: edits.plan, values: {} })}
        >
          Reset entries
        </Button>
      </div>
      {missing.length > 0 && (
        <p role="status" className="text-sm">
          The estimate is too low until these are entered or recorded:{' '}
          {missing.map((item) => item.label).join('; ')}.
        </p>
      )}
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="text-muted-foreground">
              <th className="py-1 font-normal">Provider</th>
              <th className="py-1 text-right font-normal">A month</th>
              <th className="py-1 text-right font-normal">First sync, once</th>
            </tr>
          </thead>
          <tbody>
            {estimates.map((item) => (
              <tr key={item.plan.id} className="border-t">
                <td className="py-1.5">
                  <label className="flex items-center gap-2">
                    <input
                      type="radio"
                      name="usage-cloud-plan"
                      checked={item.plan.id === plan.id}
                      onChange={() => change({ ...edits, plan: item.plan.id })}
                    />
                    {item.plan.name}
                  </label>
                </td>
                <td className="py-1.5 text-right font-medium tabular-nums">
                  {between(item.result.low, item.result.high)}
                </td>
                <td className="py-1.5 text-right tabular-nums">
                  {money(item.result.firstSync.usd)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="grid gap-x-6 gap-y-3 sm:grid-cols-2">
        {fields.map((item) => (
          <div
            key={item.key}
            className="grid grid-cols-[1fr_7rem] items-center gap-2 text-sm"
          >
            <span>
              {item.label}
              {item.note && (
                <span className="block text-xs text-muted-foreground">
                  {item.note}
                </span>
              )}
            </span>
            {field(item.key, item.initial, item.label)}
          </div>
        ))}
      </div>
      <div className="overflow-x-auto">
        <h5 className="text-sm font-medium">{plan.name}, a month</h5>
        <table className="w-full text-left text-sm">
          <tbody>
            {result.rows.map((row) => (
              <tr key={row.id} className="border-t">
                <td className="py-1.5">{rowLabels[row.id]}</td>
                <td className="py-1.5 text-right tabular-nums">
                  {between(row.low, row.high)}
                </td>
              </tr>
            ))}
            <tr className="border-t font-medium">
              <td className="py-1.5">Total</td>
              <td className="py-1.5 text-right tabular-nums">
                {between(result.low, result.high)}
              </td>
            </tr>
          </tbody>
        </table>
        <p className="mt-2 text-xs text-muted-foreground">
          By then: {round(result.attachmentsGb)} GB of attachments, a{' '}
          {round(result.databaseGb)} GB database, and{' '}
          {round(result.egressGb[0])} to {round(result.egressGb[1])} GB out a
          month. The first sync of every device adds{' '}
          {round(result.firstSync.gb)} GB once.
          {plan.externalObjectStorage &&
            ' Attachments pass through the application server, so downloads and new uploads are still charged as its traffic out.'}
        </p>
      </div>
      <div className="space-y-2">
        <h5 className="text-sm font-medium">What the records leave out</h5>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="text-muted-foreground">
                <th className="py-1 font-normal">Added on top</th>
                <th className="w-24 py-1 font-normal">Low</th>
                <th className="w-24 py-1 font-normal">High</th>
              </tr>
            </thead>
            <tbody>
              {allowances.map((item) => (
                <tr key={item.key} className="border-t">
                  <td className="py-1.5 pr-2">
                    {item.label}
                    <span className="block text-xs text-muted-foreground">
                      {item.unit}
                    </span>
                  </td>
                  {(['low', 'high'] as const).map((side, index) => (
                    <td key={side} className="py-1.5 pr-2">
                      {field(
                        `${item.key}.${side}`,
                        item.initial[index]!,
                        `${item.label}, ${side}`
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
          <li>Database indexes are in the measured database size.</li>
          <li>
            Backups are counted as full copies. Incremental backups cost less.
          </li>
          <li>
            Tax, load balancers, public addresses, monitoring, support plans and
            discounts are not included. Valkey runs on the application server.
          </li>
        </ul>
      </div>
      <details>
        <summary className="cursor-pointer text-sm font-medium">
          Unit prices for {plan.name}
        </summary>
        <div className="mt-2 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="text-muted-foreground">
                <th className="py-1 font-normal">Item</th>
                <th className="w-28 py-1 font-normal">US dollars</th>
                <th className="py-1 font-normal">Source</th>
              </tr>
            </thead>
            <tbody>
              {cloudPriceItems.map((item) => {
                const price = plan.prices[item];
                return (
                  <tr key={item} className="border-t align-top">
                    <td className="py-1.5 pr-2">
                      {priceLabels[item]}
                      <span className="block text-xs text-muted-foreground">
                        {price.detail}
                      </span>
                    </td>
                    <td className="py-1.5 pr-2">
                      {field(
                        priceKey(plan.id, item),
                        price.usd,
                        `${priceLabels[item]}, US dollars`
                      )}
                    </td>
                    <td className="py-1.5 text-xs">
                      <a
                        className="underline"
                        href={price.sourceUrl}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {new URL(price.sourceUrl).hostname}
                      </a>
                      <span className="block text-muted-foreground">
                        Checked {price.checkedAt}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {plan.freeEgressGb > 0 && (
            <p className="mt-2 text-xs text-muted-foreground">
              The first {plan.freeEgressGb} GB out each month is free.
            </p>
          )}
        </div>
      </details>
    </section>
  );
};
