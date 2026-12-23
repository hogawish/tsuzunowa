// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * @typedef {{ id?: string, url?: string, path?: string }} ItemReference
 * @typedef {{ code: string, source?: ItemReference, destination?: ItemReference,
 *   count?: number, message?: string, view?: string, setting?: string }} Difference
 * @typedef {{ mode: 'zip' | 'api' | 'plugin', runner: 'bulk' | 'browser' | 'connected',
 *   phase: 'plan' | 'apply' | 'verify' | 'sync' | 'enrich', status: 'planned' | 'blocked' | 'applied' | 'paused' | 'verified' | 'incomplete',
 *   source: { id?: string, sha256?: string, archives?: { path: string, sha256: string, size: number }[],
 *     splitExports?: { exportId: string, parts: number[], missing: number[], totalKnown: false, repeatedFiles?: number,
 *       sources: { path: string, parts: number[] }[] }[],
 *     sourceComplete?: false, legacySeparated?: boolean, legacyLayoutUnchecked?: boolean },
 *   destination: { workspaceId: string, parentId: string, rootId?: string, url?: string },
 *   counts: { pages: number, databases: number, records: number, attachments?: number },
 *   differences: Difference[],
 *   integrity?: { verified: boolean, archiveChecksVerified?: boolean, sourceComplete?: false,
 *     skipped?: { format: number, sourceHash: number | null, parts: number | null } },
 *   bodyVerification?: { mode: string, mismatches: string[] },
 *   hierarchyVerification?: { mode: string, addedNodes: string[] },
 *   rowBodyAssignments?: { notionApi: number, title: number },
 *   databaseColumnTypes?: { source: ItemReference, destination: ItemReference,
 *     notionApi?: { databaseId: string, fetchedAt: string }, columns: {
 *     name: string, sourceIndex?: number, ambiguousHeading?: boolean,
 *     sourceTypes: { type: string, rows: number }[], ambiguousRows: number,
 *     apiTypes?: { name: string, type: string, options?: string[] }[],
 *     destination?: { id: string, type: string } }[] }[],
 *   sync?: { updated: number, unchanged: number, wouldUpdate: number, reconciled: number,
 *     skipped: number, conflicts: number, dryRun: boolean, paused: boolean,
 *     columns: { sourceId: string, targetId: string, name: string }[],
 *     since: string, through: string, cursor: string },
 *   enrichment?: { databaseId: string, records: number, fieldsAdded: number,
 *     assignmentsAdded: number, viewsAdded: number, unchanged: number,
 *     wouldAdd: number, dryRun: boolean } }} Report
 */

/** @param {string} output @param {Report} report */
export async function writeMigrationReport(output, report) {
  const countsByCode = new Map();
  for (const { code, count = 1 } of report.differences) {
    countsByCode.set(code, (countsByCode.get(code) ?? 0) + count);
  }
  const { differences, ...summary } = report;
  const data = {
    schemaVersion: 1,
    ...summary,
    differenceCounts: Object.fromEntries(countsByCode),
    differences,
  };
  const path = join(output, `migration-report.${report.phase}.json`);
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(data, null, 2) + '\n', {
      flag: 'wx',
      mode: 0o600,
    });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}
