import type { CloudPlan } from '../types/server-usage';

const hoursPerMonth = 730;

export type CloudEstimateInput = {
  attachmentsGb: number;
  databaseGb: number;
  egressGbPerMonth: number;
  attachmentGrowthGbPerMonth: number;
  databaseGrowthGbPerMonth: number;
  currentUsers: number;
  plannedUsers: number;
  monthsAhead: number;
  attachmentBackupCopies: number;
  databaseBackupCopies: number;
  firstSyncGbPerDevice: number;
  devices: number;
  repeatSyncsPerMonth: number;
  /** What the records leave out. Each is a low and a high allowance. */
  databaseHeadroomPercent: [number, number];
  egressOverheadPercent: [number, number];
  storageRequestsMillions: [number, number];
};

export type CloudEstimateRow = {
  id:
    | 'appServer'
    | 'databaseServer'
    | 'databaseStorage'
    | 'objectStorage'
    | 'backups'
    | 'egress'
    | 'repeatSyncs'
    | 'storageRequests';
  low: number;
  high: number;
};

export type CloudEstimate = {
  attachmentsGb: number;
  databaseGb: number;
  egressGb: [number, number];
  rows: CloudEstimateRow[];
  /** US dollars per month. */
  low: number;
  high: number;
  /** One-time traffic when every device downloads its first copy. */
  firstSync: { gb: number; usd: number };
};

const positive = (value: number) =>
  Number.isFinite(value) && value > 0 ? value : 0;

/** Monthly list price in US dollars, `monthsAhead` months from now. */
export const estimateCloudCost = (
  plan: CloudPlan,
  input: CloudEstimateInput
): CloudEstimate => {
  const price = (item: keyof CloudPlan['prices']) =>
    positive(plan.prices[item].usd);
  const users =
    positive(input.currentUsers) && positive(input.plannedUsers)
      ? input.plannedUsers / input.currentUsers
      : 1;
  const months = positive(input.monthsAhead);
  const attachmentGrowth = positive(input.attachmentGrowthGbPerMonth) * users;
  const databaseGrowth = positive(input.databaseGrowthGbPerMonth) * users;
  const attachmentsGb =
    positive(input.attachmentsGb) + attachmentGrowth * months;
  const databaseGb = positive(input.databaseGb) + databaseGrowth * months;
  const syncGb = positive(input.firstSyncGbPerDevice);

  const at = (side: 0 | 1) => {
    // Files kept with another provider leave the server's cloud on upload.
    const egressGb =
      positive(input.egressGbPerMonth) *
        users *
        (1 + positive(input.egressOverheadPercent[side]) / 100) +
      (plan.externalObjectStorage ? attachmentGrowth : 0);
    return {
      egressGb,
      appServer: price(side ? 'appServerHigh' : 'appServerLow') * hoursPerMonth,
      databaseServer:
        price(side ? 'databaseServerHigh' : 'databaseServerLow') *
        hoursPerMonth,
      databaseStorage:
        databaseGb *
        (1 + positive(input.databaseHeadroomPercent[side]) / 100) *
        price('databaseStorage'),
      objectStorage: attachmentsGb * price('objectStorage'),
      backups:
        attachmentsGb *
          positive(input.attachmentBackupCopies) *
          price('objectStorage') +
        databaseGb *
          positive(input.databaseBackupCopies) *
          price('databaseBackup'),
      egress: Math.max(0, egressGb - plan.freeEgressGb) * price('egress'),
      // Recorded traffic already holds past syncs, so only the high side adds.
      repeatSyncs: side
        ? positive(input.repeatSyncsPerMonth) * syncGb * price('egress')
        : 0,
      storageRequests:
        positive(input.storageRequestsMillions[side]) *
        price('storageRequests'),
    };
  };

  const low = at(0);
  const high = at(1);
  const rows = (
    [
      'appServer',
      'databaseServer',
      'databaseStorage',
      'objectStorage',
      'backups',
      'egress',
      'repeatSyncs',
      'storageRequests',
    ] as const
  ).map((id) => ({ id, low: low[id], high: high[id] }));
  const firstSyncGb = positive(input.devices) * syncGb;
  return {
    attachmentsGb,
    databaseGb,
    egressGb: [low.egressGb, high.egressGb],
    rows,
    low: rows.reduce((total, row) => total + row.low, 0),
    high: rows.reduce((total, row) => total + row.high, 0),
    firstSync: { gb: firstSyncGb, usd: firstSyncGb * price('egress') },
  };
};
