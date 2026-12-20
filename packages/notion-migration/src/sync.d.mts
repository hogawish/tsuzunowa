export type Projection = Record<string, unknown>;
export type FieldSyncState = {
  source: Projection;
  destination: Projection;
  pending?: { source: Projection; expected: Projection; next: Projection };
};
export function planFieldSync(
  state: FieldSyncState,
  source: Projection,
  destination: Projection
): {
  expected: Projection;
  next: Projection;
  conflicts: { key: string; code: string }[];
  checkpoint: FieldSyncState;
  confirmed: FieldSyncState;
};
export function automaticSyncEnabled(
  workspaceEnabled: boolean,
  policies: Iterable<'on' | 'off' | 'inherit'>
): boolean;
