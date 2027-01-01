import type {
  Block,
  DatabaseNode,
  DatabaseViewNode,
  FileNode,
  FileSubtype,
  FieldValue,
  RecordNode,
  RichTextContent,
  RollupResults,
  PageExportSnapshot,
  PageShareSubject,
  PageShareFolderPreview,
  KeptStaticSite,
  SiteList,
  StaticSiteProgress,
} from '@colanode/core';

type NamedItem = { id: string; name: string };
type SharedChild = NamedItem & { avatar?: string };
export type SharedPlacement = Pick<Block, 'id' | 'parentId' | 'index'> & {
  indent?: number;
};
export type SharedFilePlacement = SharedPlacement & {
  imageAlign?: string;
  imageWidth?: string;
};
export type SharedDatabase = {
  partialSync?: true;
  editRootId?: string;
  recordRevisions?: Record<string, string>;
  database: DatabaseNode;
  nodes: (DatabaseViewNode | RecordNode | FileNode)[];
  initialViewId?: string;
  /** Left out by a server that does not work rollups out. */
  rollups?: RollupResults;
};
export type SharedFile = NamedItem & {
  mimeType?: string;
  subtype?: FileSubtype;
  /** An older server does not say. */
  canDownload?: boolean;
};
export type SharedPage = {
  partialSync?: true;
  editRootId?: string;
  createFolders?: NamedItem[];
  name: string;
  location?: SharedPageLocation;
  content: RichTextContent | null;
  revision: string | null;
  canEdit: boolean;
  /** Why it cannot be edited here. Left out by an older server. */
  locked?: boolean;
  groupSources?: import('@colanode/core').GroupAccessSource[];
  pages: SharedChild[];
  /** Folder-only paths of the additional pages in pages. No folder access. */
  folderPaths?: Record<string, { id: string; name: string }[]>;
  pagePlacements?: SharedPlacement[];
  databases?: SharedChild[];
  databasePlacements?: (SharedPlacement & { inline: boolean })[];
  linkedDatabasePlacements?: SharedPlacement[];
  files: SharedFile[];
  filePlacements?: SharedFilePlacement[];
};
export type PageShareRole = 'viewer' | 'editor';
export type PageShareInvitation = { email: string; role: PageShareRole };
export type PageShareViewer = NamedItem &
  PageShareInvitation & {
    includeFolderDescendants?: boolean;
    includeEverything?: boolean;
    partialSync?: boolean;
    /** Left out by a server whose shares cannot reach everything below. */
    seesSpace?: boolean;
  };
export type SharedPageLocation = {
  spaceName: string | null;
  ancestorNames: string[];
};
export type ManagedPageShare = NamedItem & {
  role: PageShareRole;
  location?: SharedPageLocation;
};

type PageShareAction =
  | { action: 'transfer-notion'; token: string; parent: string }
  | {
      action: 'read-export';
      offset?: number;
      /**
       * Answers with TooManyRequests at once instead of waiting for the
       * server's request limit, for a caller that can wait longer than one
       * operation may take.
       */
      reportLimit?: boolean;
    }
  | {
      action: 'start-static-site';
      /** Also takes the rows and columns that no view shows. */
      everything: boolean;
      /** The largest attachment to take, in bytes. Null takes all. */
      maxFileSize: number | null;
    }
  | {
      /** The same, written on the server to be downloaded later. */
      action: 'keep-static-site';
      everything: boolean;
      maxFileSize: number | null;
      /** The list of an earlier export, to get only what changed. */
      previous?: SiteList;
    }
  | { action: 'list-static-sites' }
  | { action: 'download-static-site' | 'delete-static-site'; exportId: string }
  | { action: 'read-static-site'; exportId: string }
  | { action: 'read' }
  | { action: 'read-database'; databaseId: string }
  | { action: 'read-linked-database'; blockId: string }
  | { action: 'list' }
  | {
      action: 'set';
      viewerId: string;
      enabled: boolean;
      role?: PageShareRole;
      includeFolderDescendants?: boolean;
      includeEverything?: boolean;
      confirmPartialSync?: PageShareRole;
      previewToken?: string;
    }
  | { action: 'preview-folder-descendants'; subject: PageShareSubject }
  | ({
      action: 'invite';
      /** Adds a registered person as a guest at once, without a link. */
      direct?: boolean;
      /** For a new share, as far as it can. */
      includeEverything?: boolean;
    } & PageShareInvitation)
  | { action: 'cancel-invitation'; email: string }
  | {
      action: 'edit';
      revision: string | null;
      content: RichTextContent;
      rootId?: string;
      databaseId?: string;
    }
  | ({ action: 'edit-shared-record' } & SharedRecordPatch)
  | { action: 'read-shared-record'; rootId: string; databaseId: string }
  | {
      action: 'shared-record-choices';
      rootId: string;
      databaseId: string;
      fieldId: string;
      search: string;
    }
  | {
      action: 'create-shared-child';
      rootId: string;
      childId: string;
      kind: 'page' | 'record';
      name: string;
    };

export type SharedRecordPatch = {
  rootId: string;
  databaseId: string;
  expectedRevision: string;
  name?: string;
  fields: Record<string, FieldValue | null>;
};

export type SharedRecordConflict = {
  revision: string;
  name: string;
  fields: Record<string, FieldValue | null>;
};

export type SharedRecordView = {
  content: RichTextContent | null;
  revision: string | null;
  canEditBody: boolean;
  pages: NamedItem[];
  files: SharedFile[];
};

export type PageShareMutationInput = {
  type: 'page.share';
  userId: string;
} & (
  | { action: 'list-user'; viewerId: string }
  | { action: 'list-space-references'; spaceId: string }
  | ({ pageId: string } & PageShareAction)
);

export type PageShareMutationOutput =
  | { action: 'preview-folder-descendants'; preview: PageShareFolderPreview }
  | {
      action: 'transfer-notion';
      result: {
        url: string | null;
        complete: boolean;
        pages: number;
        warnings: string[];
        error?: string;
      };
    }
  | { action: 'read-export'; snapshot: PageExportSnapshot }
  /** The address works once, and only for a minute. */
  | { action: 'start-static-site'; exportId: string; url: string }
  | { action: 'download-static-site'; url: string }
  | { action: 'keep-static-site'; exportId: string }
  | { action: 'list-static-sites'; exports: KeptStaticSite[] }
  | { action: 'delete-static-site' }
  | { action: 'read-static-site'; progress: StaticSiteProgress }
  | { action: 'read'; page: SharedPage }
  | { action: 'read-database'; database: SharedDatabase }
  | { action: 'list-user'; pages: ManagedPageShare[] }
  | { action: 'list-space-references'; pages: NamedItem[] }
  | {
      action: 'list';
      viewers: PageShareViewer[];
      invitations: PageShareInvitation[];
    }
  | { action: 'invite'; token?: string }
  | { action: 'set' | 'cancel-invitation' }
  | { action: 'edit'; revision?: string; locked?: boolean }
  | { action: 'edit-shared-record'; revision: string }
  | { action: 'edit-shared-record-conflict'; current: SharedRecordConflict }
  | { action: 'read-shared-record'; record: SharedRecordView }
  | { action: 'shared-record-choices'; choices: NamedItem[] }
  /** Refused is an answer: nothing was made under that ID. */
  | { action: 'create-shared-child'; id?: string; refused?: string };

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'page.share': {
      input: PageShareMutationInput;
      output: PageShareMutationOutput;
    };
  }
}
