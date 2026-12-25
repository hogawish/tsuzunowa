export type SourceCandidate = {
  id: string;
  format: 'document' | 'csv';
  kind?: 'page' | 'database' | 'record';
  path: string;
  content: string;
  references: string;
  parents?: string[];
  owners?: string[];
  /** Evidence belonging to this physical path, excluding shared API answers. */
  localHierarchy?: boolean;
  /** The export this copy belongs to, and when the copy was written there. */
  source?: string;
  modified?: number;
  /** How much its export holds. Equal copies are taken from the fullest. */
  weight?: number;
};
/** Copies that differ, where the one from a preferred export is used. */
export type SourceVersion = {
  id: string;
  format: SourceCandidate['format'];
  path: string;
  unused: string[];
  /** Rows of a table that only the copies not used hold. */
  unusedRows?: number;
  /** Columns of a table that only the copies not used hold. */
  unusedColumns?: string[];
};
export type SourceConflict = {
  id: string;
  format: SourceCandidate['format'] | 'mixed';
  reason:
    | 'row-owner-conflict'
    | 'parent-conflict'
    | 'content-conflict'
    | 'reference-conflict'
    | 'source-kind-conflict';
  paths: string[];
  owners?: string[];
  parents?: string[];
};
export function unifyNotionSources(
  candidates: readonly SourceCandidate[],
  options?: {
    /** Exports to take a page from when its copies differ, best first. */
    prefer?: readonly string[];
  }
): {
  aliases: Map<string, string>;
  held: Set<string>;
  conflicts: SourceConflict[];
  representatives: string[];
  versions: SourceVersion[];
};
