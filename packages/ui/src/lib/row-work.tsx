import { toast } from 'sonner';

import { RowFailures } from '@colanode/ui/components/databases/tables/row-failures';

// Fewer than this are done before anybody could read a number or stop them.
const COUNTED_FROM = 20;
const REPORT_EVERY = 200;

export type RowFailure = { id: string; name: string; reason: string };

export const countRows = (count: number) =>
  `${count.toLocaleString('en')} ${count === 1 ? 'row' : 'rows'}`;

export const readReason = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback;

let running = 0;
const warnBeforeLeaving = (event: BeforeUnloadEvent) => {
  event.preventDefault();
  event.returnValue = true;
};

/**
 * Shows how far work on many rows has come while the person goes on with
 * something else. The rows are worked on from here, so closing the tab leaves
 * the rest undone: a browser asks first. A desktop window cannot ask, and must
 * not be kept from closing.
 */
export const startRowWork = (verb: string, total: number, isWeb: boolean) => {
  let id: string | number | undefined;
  let isStopped = false;
  let shownAt = 0;
  const show = (done: number) => {
    shownAt = Date.now();
    id = toast.loading(
      isStopped
        ? 'Stopping…'
        : total < COUNTED_FROM
          ? `${verb}…`
          : `${verb} ${done.toLocaleString('en')} of ${countRows(total)}…`,
      {
        id,
        duration: Infinity,
        action:
          isStopped || total < COUNTED_FROM
            ? undefined
            : {
                label: 'Stop',
                onClick: (event) => {
                  // The notice stays to say how it ended.
                  event.preventDefault();
                  isStopped = true;
                  show(done);
                },
              },
      }
    );
  };
  show(0);
  if (isWeb && running++ === 0)
    window.addEventListener('beforeunload', warnBeforeLeaving);

  return {
    get isStopped() {
      return isStopped;
    },
    report: (done: number) => {
      if (!isStopped && Date.now() - shownAt >= REPORT_EVERY) show(done);
    },
    /** Ends it, and returns the notice so that the result can replace it. */
    end: () => {
      if (isWeb && --running === 0)
        window.removeEventListener('beforeunload', warnBeforeLeaving);
      return id;
    },
  };
};

export type RowWork = ReturnType<typeof startRowWork>;

/**
 * Says what became of the rows. A notice that names rows which were left as
 * they are stays until it is closed.
 */
export const reportRowWork = ({
  id,
  verb,
  done,
  total,
  failures,
  isStopped,
  notes = [],
}: {
  id: string | number | undefined;
  /** What was done, such as "Updated". */
  verb: string;
  done: number;
  total: number;
  failures: RowFailure[];
  isStopped: boolean;
  notes?: string[];
}) => {
  const texts = [...(isStopped ? ['You stopped it.'] : []), ...notes];
  const isWhole = done === total;
  const options = {
    id,
    action: undefined,
    closeButton: failures.length > 0,
    duration: failures.length > 0 ? Infinity : 15_000,
    description:
      failures.length > 0 ? (
        <RowFailures failures={failures} notes={texts} />
      ) : texts.length > 0 ? (
        texts.join(' ')
      ) : undefined,
  };
  const title = isWhole
    ? `${verb} ${countRows(done)}`
    : `${verb} ${done.toLocaleString('en')} of ${countRows(total)}`;
  if (isWhole) toast.success(title, options);
  else if (done === 0 && failures.length > 0) toast.error(title, options);
  else toast.warning(title, options);
};
