// SPDX-License-Identifier: Apache-2.0
import { isDeepStrictEqual as equal } from 'node:util';

// A missing key is incomplete evidence, whereas a present null is a real clear.
const owns = (object, key) => Object.hasOwn(object, key);

/**
 * Reconcile independently captured source and destination baselines. The caller
 * persists `pending` before writing, uses `expected` in its atomic update, and
 * advances to `confirmed` only after an independent readback. No values belong
 * in the public difference report; keys and reason codes are sufficient.
 */
export function planFieldSync(state, source, destination) {
  const base = {
    source: { ...state.source },
    destination: { ...state.destination },
  };
  const conflicts = [];
  // Recover a successful write whose response/checkpoint update was lost.
  // Never interpret the old write intent as permission to overwrite a new edit.
  for (const key of Object.keys(state.pending?.next ?? {})) {
    const pending = state.pending;
    if (!owns(destination, key)) {
      conflicts.push({ key, code: 'destination-incomplete' });
    } else if (equal(destination[key], pending.next[key])) {
      base.source[key] = pending.source[key];
      base.destination[key] = pending.next[key];
    } else if (!equal(destination[key], pending.expected[key])) {
      conflicts.push({ key, code: 'destination-changed' });
    } else if (!owns(source, key) || !equal(source[key], pending.source[key])) {
      conflicts.push({ key, code: 'source-changed-with-pending-write' });
    }
  }
  const expected = {},
    next = {},
    nextSource = {};
  const blocked = new Set(conflicts.map(({ key }) => key));
  for (const key of new Set([
    ...Object.keys(base.source),
    ...Object.keys(source),
  ])) {
    if (blocked.has(key)) continue;
    if (!owns(source, key) || !owns(destination, key)) {
      conflicts.push({ key, code: 'projection-incomplete' });
      continue;
    }
    if (!owns(base.source, key) || !owns(base.destination, key)) {
      conflicts.push({ key, code: 'baseline-missing' });
      continue;
    }
    if (equal(source[key], base.source[key])) continue;
    if (equal(source[key], destination[key])) {
      base.source[key] = source[key];
      base.destination[key] = destination[key];
    } else if (equal(destination[key], base.destination[key])) {
      expected[key] = destination[key];
      next[key] = source[key];
      nextSource[key] = source[key];
    } else conflicts.push({ key, code: 'destination-changed' });
  }
  // Retain unresolved intents across retries. Otherwise a third edit could turn
  // an unconfirmed write into a new, apparently safe baseline.
  const unresolved = Object.fromEntries(
    Object.entries(state.pending?.next ?? {}).filter(([key]) =>
      blocked.has(key)
    )
  );
  const pending =
    Object.keys(next).length || Object.keys(unresolved).length
      ? {
          source: {
            ...Object.fromEntries(
              Object.keys(unresolved).map((key) => [
                key,
                state.pending.source[key],
              ])
            ),
            ...nextSource,
          },
          expected: {
            ...Object.fromEntries(
              Object.keys(unresolved).map((key) => [
                key,
                state.pending.expected[key],
              ])
            ),
            ...expected,
          },
          next: { ...unresolved, ...next },
        }
      : undefined;
  return {
    expected,
    next,
    conflicts,
    checkpoint: { ...base, ...(pending && { pending }) },
    confirmed: {
      source: { ...base.source, ...nextSource },
      destination: { ...base.destination, ...next },
      ...(Object.keys(unresolved).length && {
        pending: {
          source: Object.fromEntries(
            Object.keys(unresolved).map((key) => [
              key,
              state.pending.source[key],
            ])
          ),
          expected: Object.fromEntries(
            Object.keys(unresolved).map((key) => [
              key,
              state.pending.expected[key],
            ])
          ),
          next: unresolved,
        },
      }),
    },
  };
}

// Nearest explicit target policy wins inside an enabled Workspace. A Workspace
// pause is a master stop for automatic runs; manual requests still need ACL and
// connection checks in the adapter and do not change any automatic policy.
export function automaticSyncEnabled(workspaceEnabled, policies) {
  if (!workspaceEnabled) return false;
  for (const policy of policies) {
    if (policy === 'off') return false;
    if (policy === 'on') return true;
    if (policy !== 'inherit') throw new Error('Invalid Notion sync policy');
  }
  return true;
}
