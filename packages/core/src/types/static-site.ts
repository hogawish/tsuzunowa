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
  problems: { page: string; file: string; reason: string }[];
  problemCount: number;
  /** Why it failed, for the person who asked for it. */
  error?: string;
};
