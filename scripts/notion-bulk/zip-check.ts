import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';

import { fingerprintZip, type PendingZip } from './archive';
import { commit, putMeta, requireCheckedZip } from './checkpoint';

export function clearZipCheck(db: DatabaseSync) {
  db.exec("DELETE FROM meta WHERE name='pendingZipCheck'");
}

// The checkpoint owns the node payloads. Only node creation may overlap the
// source check. Never close the checkpoint or report a pause before it settles.
export async function withZipCheck<T>(
  db: DatabaseSync,
  source: PendingZip,
  run: (failed: () => boolean, wait: () => Promise<void>) => Promise<T>
) {
  requireCheckedZip(db);
  commit(db, () => {
    putMeta(db, 'pendingZipCheck', 'checking');
    db.exec("DELETE FROM meta WHERE name='verification'");
  });
  let failure: Error | undefined;
  const checked = fingerprintZip(source.path, source.identity)
    .then(({ sha256 }) => {
      assert.equal(
        sha256,
        source.expectedSha256,
        'The ZIP changed since planning.'
      );
      clearZipCheck(db);
    })
    .catch((cause: unknown) => {
      failure = new Error(
        'ZIP check failed. Some nodes may already exist. Review the destination and restore the planned ZIP before apply --confirm-zip-recovery. ' +
          (cause instanceof Error ? cause.message : 'Could not read ZIP.'),
        { cause }
      );
    });
  const wait = async () => {
    await checked;
    if (failure) throw failure;
  };
  const [result] = await Promise.allSettled([
    Promise.resolve().then(() => run(() => !!failure, wait)),
    checked,
  ]);
  if (failure) {
    putMeta(db, 'pendingZipCheck', 'failed');
    throw failure;
  }
  if (result.status === 'rejected') throw result.reason;
  return result.value;
}
