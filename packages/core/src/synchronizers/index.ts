export * from './node-updates';
export * from './users';
export * from './node-reactions';
export * from './node-interactions';
export * from './node-tombstones';
export * from './node-archives';
export * from './collaborations';
export * from './document-updates';
export * from './record-results';

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface SynchronizerMap {}

export type SynchronizerInput = SynchronizerMap[keyof SynchronizerMap]['input'];
