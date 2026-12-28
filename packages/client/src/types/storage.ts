/** What a workspace keeps on this device, as measured. */
export type WorkspaceStorageUsage = {
  userId: string;
  name: string;
  email: string;
  server: string;
  text: { bytes: number; pages: number };
  files: { bytes: number; files: number };
  /** The rest of the database: titles, database rows, people and indexes. */
  otherBytes: number;
  /** Room in the database file that is used again before the file grows. */
  freeBytes: number;
};

export type BrowserStorageClearResult = {
  freedBytes: number;
  unsentPages: number;
  openPages: number;
  unsentFiles: number;
  openFiles: number;
  failedWorkspaces: number;
};

export type BrowserStorageUsage = {
  workspaces: WorkspaceStorageUsage[];
  clearing: boolean;
  lastClear: BrowserStorageClearResult | null;
};
