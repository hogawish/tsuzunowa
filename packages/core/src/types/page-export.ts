import type { FileSubtype } from './files';
import type { RollupAnswer } from '../lib/rollups';
import type { RichTextContent } from '../registry/documents/rich-text';
import type { DatabaseViewAttributes } from '../registry/nodes/database-view';
import type { FieldAttributes } from '../registry/nodes/field';
import type { FieldValue } from '../registry/nodes/field-value';

export type PageExportKind = 'page' | 'folder' | 'database' | 'record';
export type PageExportChild = {
  id: string;
  name: string;
  kind: PageExportKind;
  /** Where somebody put it in the sidebar. Left out when it was never moved. */
  index?: string;
};
export type PageExportFile = {
  id: string;
  name: string;
  subtype: FileSubtype;
  mimeType: string;
  size: number;
};
/**
 * What only another Tsuzunowa workspace can use. The Notion exports do not
 * read it.
 */
export type PageExportTransfer = {
  /** The id this node had before it was imported here. */
  originId?: string;
  avatar?: string;
  createdAt: string;
  updatedAt: string | null;
  locked?: boolean;
  views?: (DatabaseViewAttributes & { id: string })[];
  coverFileId?: string;
  /** Files shown in the body or as the cover, and the files of a folder. */
  files: PageExportFile[];
};
export type PageExportSnapshot = PageExportChild & {
  content: RichTextContent | null;
  fields?: Record<string, FieldAttributes>;
  values?: Record<string, FieldValue>;
  /**
   * What the rollups of this row show to the person exporting. Apart from the
   * values, so that an import does not take a result for something typed.
   */
  rollups?: Record<string, RollupAnswer>;
  nameField?: string;
  metadata?: {
    createdAt: string;
    updatedAt: string | null;
    createdBy: string;
    updatedBy: string | null;
  };
  files: { id: string; name: string; subtype: FileSubtype; mimeType: string }[];
  children: PageExportChild[];
  nextOffset: number | null;
  /** On the first page of the children only. */
  transfer?: PageExportTransfer;
};

/** The metadata property that holds the id a node had where it came from. */
export const TRANSFER_ORIGIN_KEY = 'tsuzunowa.id';
