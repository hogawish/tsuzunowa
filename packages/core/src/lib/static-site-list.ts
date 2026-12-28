/** The list of all files in an export. It is what an update is made from. */
export const SITE_LIST = 'export.json';
/** In the archive of an update, below which its files are. */
export const SITE_UPDATE_ROOT = 'new/';
/**
 * Goes up when files get other names or the list another form. An older export
 * is then replaced as a whole.
 */
export const SITE_FORMAT = 1;

/** Enough for the list of more than a hundred thousand files. */
export const SITE_LIST_LIMIT = 32 * 1024 * 1024;

export type SiteListFile = {
  size: number;
  sha256: string;
  /** For an attachment: tells its version apart without reading it. */
  source?: string;
};

export type SiteList = {
  format: number;
  /** Which page was exported. */
  site: string;
  files: Record<string, SiteListFile>;
  /** The SHA-256 of all of the above. */
  check: string;
};

export type SiteListProblem = 'damaged' | 'other-format' | 'other-page';

const sitePath =
  /^(?:index\.html|contents\.html|missing-files\.html|assets\/(?:site\.css|site\.js|sidebar\.js)|pages\/[0-9a-f]{20}\.html|files\/[0-9a-f]{20}-[^<>:"/\\|?*\p{Cc}]{0,80})$/u;

/**
 * Whether an export may have a file there. Everything that writes or deletes
 * files by a list asks this first, as the list may come from anywhere.
 */
export const isSitePath = (path: string): boolean =>
  sitePath.test(path) && !/[. ]$/.test(path);

export const isSiteAttachment = (path: string): boolean =>
  path.startsWith('files/');

const comparePaths = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The same files always give the same list, in whatever order they came. */
export const createSiteList = (
  site: string,
  files: Record<string, SiteListFile>,
  sha256: (text: string) => string
): SiteList => {
  const content = {
    format: SITE_FORMAT,
    site,
    files: Object.fromEntries(
      Object.entries(files)
        .sort(([a], [b]) => comparePaths(a, b))
        .map(([path, { size, sha256: hash, source }]) => [
          path,
          { size, sha256: hash, ...(source !== undefined && { source }) },
        ])
    ),
  };
  return { ...content, check: sha256(JSON.stringify(content)) };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Reads a list that was kept outside the app, and trusts nothing in it. */
export const readSiteList = (
  value: unknown,
  sha256: (text: string) => string,
  site?: string
): SiteList | SiteListProblem => {
  if (!isRecord(value) || typeof value.format !== 'number') return 'damaged';
  if (value.format !== SITE_FORMAT) return 'other-format';
  if (typeof value.site !== 'string' || !isRecord(value.files))
    return 'damaged';
  const files: Record<string, SiteListFile> = {};
  for (const [path, file] of Object.entries(value.files)) {
    if (
      !isSitePath(path) ||
      !isRecord(file) ||
      !Number.isSafeInteger(file.size) ||
      Number(file.size) < 0 ||
      typeof file.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(file.sha256) ||
      (file.source !== undefined && typeof file.source !== 'string')
    )
      return 'damaged';
    files[path] = {
      size: Number(file.size),
      sha256: file.sha256,
      ...(file.source !== undefined && { source: file.source }),
    };
  }
  const list = createSiteList(value.site, files, sha256);
  if (list.check !== value.check) return 'damaged';
  return site !== undefined && site !== list.site ? 'other-page' : list;
};
