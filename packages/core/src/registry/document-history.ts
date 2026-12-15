export type DocumentHistoryVersion = {
  revision: string;
  capturedAt: string;
};

export type DocumentHistoryBlock = {
  type: string;
  text: string;
};

export type DocumentHistoryChange = {
  id: string;
  kind: 'added' | 'removed' | 'changed' | 'moved';
  before: DocumentHistoryBlock | null;
  after: DocumentHistoryBlock | null;
};

export type DocumentHistoryResponse = {
  versions: DocumentHistoryVersion[];
  nextCursor: string | null;
  comparison: DocumentHistoryChange[] | null;
};
