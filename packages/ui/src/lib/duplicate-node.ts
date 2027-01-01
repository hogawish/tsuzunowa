import type { NodeDuplicateReport } from '@colanode/client/mutations';
import { wait } from '@colanode/ui/lib/wait';

const NAMES_SHOWN = 3;

const listNames = (names: string[]) => {
  const more = names.length - NAMES_SHOWN;
  return `${names.slice(0, NAMES_SHOWN).join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
};

/** Says what the copies leave out or share with their originals. */
export const describeCopies = (reports: NodeDuplicateReport[]): string[] => {
  const notes: string[] = [];
  const missingFiles = reports.flatMap((report) => report.missingFiles);
  const skippedFields = [
    ...new Set(reports.flatMap((report) => report.skippedFields)),
  ];
  const skippedChildren = reports.reduce(
    (count, report) => count + report.skippedChildren,
    0
  );
  if (missingFiles.length > 0)
    notes.push(`Attachments not copied: ${listNames(missingFiles)}.`);
  if (skippedFields.length > 0)
    notes.push(`Values with no clear match here: ${listNames(skippedFields)}.`);
  if (skippedChildren > 0) {
    notes.push(
      skippedChildren === 1
        ? '1 subpage was not copied.'
        : `${skippedChildren} subpages were not copied.`
    );
  }
  if (reports.some((report) => report.childrenUnknown))
    notes.push(
      'This workspace is still loading, so subpages were not copied. Try again when it has finished.'
    );
  if (reports.some((report) => report.sharesDatabases))
    notes.push('Databases in the copy show the same rows as the original.');
  if (reports.some((report) => report.databasesInSource))
    notes.push('Deleting the original also deletes the databases in it.');
  return notes;
};

/** As many as the server answers about in one request. */
export const ROWS_READ_AHEAD = 50;

/** Reads what copies of these rows need, as soon as the server lets it. */
export const prepareCopies = async (
  userId: string,
  nodeIds: string[],
  isStopped: () => boolean
): Promise<void> => {
  while (!isStopped()) {
    const result = await window.colanode.executeMutation({
      type: 'node.duplicate.prepare',
      userId,
      nodeIds,
    });
    // Each copy can still ask for itself, and says what is wrong if it cannot.
    if (!result.success || result.output.waitFor === 0) return;
    const until = Date.now() + result.output.waitFor;
    while (Date.now() < until && !isStopped()) await wait(250);
  }
};

/** Makes one copy, waiting for as long as its attachments take. */
export const requestCopy = async (input: {
  userId: string;
  nodeId: string;
  duplicateId: string;
  parentId?: string;
}): Promise<NodeDuplicateReport> => {
  for (;;) {
    const result = await window.colanode.executeMutation({
      type: 'node.duplicate',
      ...input,
    });
    if (!result.success) throw new Error(result.error.message);
    if (result.output.status === 'done') return result.output;
  }
};
