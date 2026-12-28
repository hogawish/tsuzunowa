export type StaticSiteProblem = {
  pageId: string;
  page: string;
  fileId: string;
  file: string;
  size: number;
  reason: string;
};

/** What a finished export holds, and what it does not. */
export type StaticSiteSummary = {
  /** Pages and folders. */
  pages: number;
  databases: number;
  rows: number;
  files: number;
  fileBytes: number;
  /** Attachments above the chosen size. */
  leftOutFiles: number;
  leftOutBytes: number;
  /** Databases that a page shows, and that may not be read. */
  unreadableDatabases: number;
  /** People whose name is written on a page. */
  namedPeople: number;
  /** Whether people are shown as "Unknown". */
  peopleHidden: boolean;
};

/** How far the export of a page as a static site has come. */
export type StaticSiteProgress = {
  state: 'waiting' | 'reading' | 'writing' | 'done' | 'failed';
  pages: number;
  totalPages: number;
  files: number;
  totalFiles: number;
  bytes: number;
  totalBytes: number;
  /** Files that should be in the export and are not. The first of them only. */
  problems: StaticSiteProblem[];
  problemCount: number;
  summary?: StaticSiteSummary;
  /** Why it failed, for the person who asked for it. */
  error?: string;
  /** The archive, while the server keeps it to be downloaded later. */
  archive?: { name: string; size: number; sha256: string; expiresAt: string };
};

export type KeptStaticSite = {
  id: string;
  startedAt: string;
  progress: StaticSiteProgress;
};
