/** Human-directed, page-scoped transfer. Identifiers are correspondence only,
 * never authorization. Provider text/URLs never discover local bindings. */
export type NotionPageDirection = 'pull' | 'push';
export type NotionPagePairStatus =
  | 'unbased'
  | 'same'
  | 'accepted-difference'
  | 'unchanged-difference'
  | 'local-change'
  | 'notion-change'
  | 'conflict'
  | 'unavailable';
export type NotionPageDifference = {
  code: string;
  message: string;
  side?: 'local' | 'notion';
  slotId?: string;
};
export type NotionPageTextRun = {
  text: string;
  marks?: ('bold' | 'italic' | 'underline' | 'strike' | 'code')[];
  href?: string;
  color?: string;
  highlight?: string;
};
export type NotionPageSlot = {
  id: string;
  kind: string;
  path: string[];
  text: string;
  runs: NotionPageTextRun[];
  supported: boolean;
  differences: NotionPageDifference[];
};
export type NotionPageOutline = {
  id: string;
  kind: string;
  label: string;
  slotId?: string;
  supported: boolean;
  runs?: NotionPageTextRun[];
  icon?: string | null;
  background?: string | null;
  checked?: boolean;
  children: NotionPageOutline[];
};
export type NotionPageDisplayRow = {
  id: string;
  kind: string;
  depth: number;
  text: string;
  runs: NotionPageTextRun[];
  icon?: string | null;
  background?: string | null;
  checked?: boolean;
  supported: boolean;
};
export type NotionPageSide = {
  id: string;
  title: string;
  url: string | null;
  revision: string;
  fingerprint: string;
  complete: boolean;
  outline: NotionPageOutline[];
  slots: NotionPageSlot[];
  differences: NotionPageDifference[];
};
export type NotionPagePair = {
  id: string;
  localSlotId: string;
  notionSlotId: string;
  status: NotionPagePairStatus;
  baselineAt: string | null;
};
export type NotionPageBinding = {
  id: string;
  pageId: string;
  connectionId: string;
  sourcePageId: string;
  version: number;
};
export type NotionPageTransferState = {
  binding: NotionPageBinding | null;
  candidates: { id: string; url: string; reason: string }[];
  canEdit: boolean;
  canCompare: boolean;
  canLink?: boolean;
  requiresSourceApproval?: boolean;
  pendingTransfer?: {
    id: string;
    status: NotionPageOperationStatus;
    canClose: boolean;
  };
  canApprovePush: boolean;
  // A local pending edit disables Apply; its queue is never cleared here.
  localPending: boolean;
  recentOperations?: NotionPageOperation[];
};
export type NotionPageComparison = {
  id: string;
  binding: NotionPageBinding;
  local: NotionPageSide;
  notion: NotionPageSide;
  pairs: NotionPagePair[];
  differences: NotionPageDifference[];
  createdAt: string;
  expiresAt: string;
  page: {
    localText: string;
    notionText: string;
    status: NotionPagePairStatus;
    similarity: number | null;
    commonCharacters: number | null;
    localCharacters: number;
    notionCharacters: number;
    diff: { kind: 'same' | 'added' | 'removed'; text: string }[];
    truncated: boolean;
    scope: string;
    structureDifferent: boolean;
    reference?: { kind: 'last-comparison'; at: string };
    rows: {
      local?: NotionPageDisplayRow;
      notion?: NotionPageDisplayRow;
      change: 'same' | 'changed' | 'added' | 'removed';
    }[];
  };
};
export type NotionPageSelection = {
  pairId?: string;
  direction: NotionPageDirection;
  // Without a pair, explicitly copy the selected slot to the page end.
  sourceSlotId?: string;
  // A wholly supported outline subtree can be copied with its structure.
  sourceOutlineId?: string;
  mode: 'update' | 'append';
  // Human-entered text is previewed before applying; it does not merge itself.
  editedText?: string;
};
export type NotionPagePushApproval = {
  id: string;
  sourcePageId: string;
  pageId: string;
  workspaceName: string | null;
  expiresAt: string;
};
export type NotionPagePlannedChange = {
  id: string;
  selection: NotionPageSelection;
  before: string;
  after: string;
  targetSlotId: string | null;
  differences: NotionPageDifference[];
};
export type NotionPagePreview = {
  id: string;
  comparisonId: string;
  expiresAt: string;
  changes: NotionPagePlannedChange[];
  differences: NotionPageDifference[];
  canApply: boolean;
  blockedReason: string | null;
  requiresPushApproval: boolean;
  // Public block PATCH has no documented document-generation CAS.
  requiresExternalRaceAcknowledgement: boolean;
  direction: NotionPageDirection;
  beforeText: string;
  afterText: string;
  sourceOutlineId: string;
  targetOutlineId?: string;
  placement: 'replace' | 'before' | 'after' | 'end';
};
export type NotionPageOperationStatus =
  | 'ready'
  | 'running'
  | 'waiting'
  | 'uncertain'
  | 'conflict'
  | 'blocked'
  | 'partially-applied'
  | 'closed'
  | 'completed';
export type NotionPageOperation = {
  id: string;
  previewId: string;
  status: NotionPageOperationStatus;
  completed: number;
  total: number;
  retryAt: string | null;
  message: string | null;
  differences: NotionPageDifference[];
};

/** The UI receives this adapter as props. It must not persist a write token in
 * component/query caches. Authorization remains actor/page/source scoped. */
export interface NotionPageTransferApi {
  state(): Promise<NotionPageTransferState>;
  closePending(input: {
    operationId: string;
    confirmUnverified: true;
  }): Promise<NotionPageTransferState>;
  link(input: {
    connectionId: string;
    source: string;
    confirm: true;
  }): Promise<NotionPageTransferState>;
  compare(): Promise<NotionPageComparison>;
  pair(input: {
    comparisonId: string;
    localSlotId: string;
    notionSlotId: string;
  }): Promise<NotionPageComparison>;
  baseline(input: {
    comparisonId: string;
    pairIds: string[];
    confirm: true;
  }): Promise<NotionPageComparison>;
  approvePush(input: {
    comparisonId: string;
    token: string;
    confirmSourceWrite: true;
  }): Promise<NotionPagePushApproval>;
  preview(input: {
    comparisonId: string;
    direction: NotionPageDirection;
    sourceOutlineId: string;
    targetOutlineId?: string;
    placement: 'replace' | 'before' | 'after' | 'end';
    editedText?: string;
    pushApprovalId?: string;
  }): Promise<NotionPagePreview>;
  apply(input: {
    previewId: string;
    confirm: true;
    acknowledgeDifferences: boolean;
    acknowledgeExternalRace: boolean;
  }): Promise<NotionPageOperation>;
  operation(id: string): Promise<NotionPageOperation>;
  reconcile(input: {
    operationId: string;
    confirmObserved?: boolean;
  }): Promise<NotionPageOperation>;
}

export type NotionPageTransferRequest =
  | { action: 'state' | 'compare' }
  | {
      action: 'close-pending';
      input: Parameters<NotionPageTransferApi['closePending']>[0];
    }
  | { action: 'link'; input: Parameters<NotionPageTransferApi['link']>[0] }
  | { action: 'pair'; input: Parameters<NotionPageTransferApi['pair']>[0] }
  | {
      action: 'baseline';
      input: Parameters<NotionPageTransferApi['baseline']>[0];
    }
  | {
      action: 'approve-push';
      input: Parameters<NotionPageTransferApi['approvePush']>[0];
    }
  | {
      action: 'preview';
      input: Parameters<NotionPageTransferApi['preview']>[0];
    }
  | { action: 'apply'; input: Parameters<NotionPageTransferApi['apply']>[0] }
  | { action: 'operation'; input: { operationId: string } }
  | {
      action: 'reconcile';
      input: Parameters<NotionPageTransferApi['reconcile']>[0];
    };
export type NotionPageTransferResult =
  | NotionPageTransferState
  | NotionPageComparison
  | NotionPagePushApproval
  | NotionPagePreview
  | NotionPageOperation;
