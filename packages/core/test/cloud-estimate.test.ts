import { expect, it } from 'vitest';

import {
  cloudPriceItems,
  estimateCloudCost,
  type CloudEstimateInput,
  type CloudPlan,
} from '../src';

const usd: Record<(typeof cloudPriceItems)[number], number> = {
  appServerLow: 0.1,
  appServerHigh: 0.2,
  databaseServerLow: 0.1,
  databaseServerHigh: 0.2,
  databaseStorage: 0.1,
  databaseBackup: 0.1,
  objectStorage: 0.02,
  egress: 0.1,
  storageRequests: 5,
};
const plan: CloudPlan = {
  id: 'test',
  name: 'Test',
  externalObjectStorage: false,
  freeEgressGb: 100,
  prices: Object.fromEntries(
    cloudPriceItems.map((item) => [
      item,
      {
        usd: usd[item],
        detail: 'test',
        sourceUrl: 'https://example.com/',
        checkedAt: '2026-01-01',
      },
    ])
  ) as CloudPlan['prices'],
};
const input: CloudEstimateInput = {
  attachmentsGb: 100,
  databaseGb: 10,
  egressGbPerMonth: 100,
  attachmentGrowthGbPerMonth: 10,
  databaseGrowthGbPerMonth: 1,
  currentUsers: 10,
  plannedUsers: 20,
  monthsAhead: 5,
  attachmentBackupCopies: 1,
  databaseBackupCopies: 2,
  firstSyncGbPerDevice: 2,
  devices: 20,
  repeatSyncsPerMonth: 3,
  databaseHeadroomPercent: [0, 100],
  egressOverheadPercent: [0, 50],
  storageRequestsMillions: [0, 2],
};
const row = (result: ReturnType<typeof estimateCloudCost>, id: string) => {
  const found = result.rows.find((item) => item.id === id)!;
  return [found.low, found.high].map((value) => Number(value.toFixed(6)));
};

it('scales growth and traffic with people, and adds allowances on the high side', () => {
  const result = estimateCloudCost(plan, input);
  expect(result.attachmentsGb).toBe(200);
  expect(result.databaseGb).toBe(20);
  expect(result.egressGb).toEqual([200, 300]);
  expect(row(result, 'appServer')).toEqual([73, 146]);
  expect(row(result, 'databaseStorage')).toEqual([2, 4]);
  expect(row(result, 'objectStorage')).toEqual([4, 4]);
  expect(row(result, 'backups')).toEqual([8, 8]);
  // The free allowance comes off once.
  expect(row(result, 'egress')).toEqual([10, 20]);
  expect(row(result, 'repeatSyncs')).toEqual([0, 0.6]);
  expect(row(result, 'storageRequests')).toEqual([0, 10]);
  expect(result.low).toBeCloseTo(170);
  expect(result.high).toBeCloseTo(338.6);
  // One-time traffic is not part of the monthly total.
  expect(result.firstSync.gb).toBe(40);
  expect(result.firstSync.usd).toBeCloseTo(4);
});

it('charges uploads as traffic when attachments live with another provider', () => {
  const result = estimateCloudCost(
    { ...plan, externalObjectStorage: true },
    input
  );
  expect(result.egressGb).toEqual([220, 320]);
});

it('ignores missing and negative numbers', () => {
  const result = estimateCloudCost(plan, {
    ...input,
    attachmentGrowthGbPerMonth: -5,
    egressGbPerMonth: Number.NaN,
    currentUsers: 0,
  });
  expect(result.attachmentsGb).toBe(100);
  expect(row(result, 'egress')).toEqual([0, 0]);
});
