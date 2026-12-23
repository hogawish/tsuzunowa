import type {
  RichTextContent,
  NotionPageSide,
  NotionPageSlot,
  NotionPageTextRun,
  NotionPageComparison,
  NotionPageSelection,
  NotionPageDifference,
  NotionPagePairStatus,
} from '@colanode/core';
export function pageHash(value: unknown): string;
export function normalizeRuns(
  input: unknown[],
  side: 'local' | 'notion'
): { runs: NotionPageTextRun[]; loss: string[] };
export function localPageSide(
  id: string,
  title: string,
  revision: string | null,
  body: RichTextContent
): NotionPageSide;
export function notionPageSide(page: any, tree: any[]): NotionPageSide;
export function slotValue(slot: NotionPageSlot | undefined): string | null;
export function classifyPagePair(
  local: NotionPageSlot | undefined,
  notion: NotionPageSlot | undefined,
  baseline?: { local: string | null; notion: string | null } | null
): NotionPagePairStatus;
export function localInline(runs: NotionPageTextRun[]): any[];
export function notionRichText(runs: NotionPageTextRun[]): any[];
export function replaceLocalSlot(
  body: RichTextContent,
  slotId: string,
  runs: NotionPageTextRun[]
): RichTextContent;
export function planPageSelection(
  comparison: NotionPageComparison,
  selection: NotionPageSelection
): {
  runs: NotionPageTextRun[];
  sourceSlotId: string;
  targetSlotId: string | null;
  before: string;
  after: string;
  differences: NotionPageDifference[];
};
export function appendLocalParagraph(
  body: RichTextContent,
  pageId: string,
  blockId: string,
  runs: NotionPageTextRun[]
): RichTextContent;
export function flattenPageRows(
  side: NotionPageSide
): import('@colanode/core').NotionPageDisplayRow[];
export function pageBaseline(
  local: NotionPageSide,
  notion: NotionPageSide
): { local: string; notion: string };
export function comparePageSides(
  local: NotionPageSide,
  notion: NotionPageSide,
  baseline?: { local: string; notion: string } | null
): NotionPageComparison['page'];
export function findPageRegion(
  side: NotionPageSide,
  id: string
): import('@colanode/core').NotionPageOutline | null;
export function regionText(
  region: import('@colanode/core').NotionPageOutline
): string;
export type PageRegionInput = Parameters<
  import('@colanode/core').NotionPageTransferApi['preview']
>[0];
export function planPageRegion(
  comparison: NotionPageComparison,
  input: PageRegionInput
): {
  source: import('@colanode/core').NotionPageOutline;
  target: import('@colanode/core').NotionPageOutline | null;
  changes: {
    sourceSlotId: string;
    targetSlotId: string;
    runs: NotionPageTextRun[];
    before: string;
    after: string;
  }[];
  before: string;
  after: string;
};
export function regionToNotion(
  region: import('@colanode/core').NotionPageOutline,
  depth?: number
): any;
export function insertLocalRegion(
  body: RichTextContent,
  pageId: string,
  region: import('@colanode/core').NotionPageOutline,
  targetId: string | null,
  placement: string,
  makeId: () => string
): { body: RichTextContent; id: string };
