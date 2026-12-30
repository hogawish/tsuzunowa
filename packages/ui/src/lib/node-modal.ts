// Added in the Tsuzunowa fork.
import type { AnyRouter, HistoryState } from '@tanstack/react-router';

declare module '@tanstack/react-router' {
  interface HistoryState {
    /** How many entries back the page under a modal is. */
    modalDepth?: number;
  }
}

const MODAL_ROUTE = '/workspace/$userId/$nodeId/modal/$modalNodeId';
const PAGE_ROUTE = '/workspace/$userId/$nodeId';

/**
 * The state for an entry that opens a node over the page that is open now, or
 * over a modal of that page. Without it a modal still closes, but the entries
 * that led to it stay in the history.
 */
export const overThisPage = (current: HistoryState): HistoryState => ({
  modalDepth: (current.modalDepth ?? 0) + 1,
});

// Going back takes a moment. Escape and a click outside it, one right after
// the other, must not go back twice.
const closing = new WeakSet<AnyRouter>();

/**
 * Closes the modal, and leaves the history as it was before the modal opened.
 * Going on to the page instead would add an entry each time, and Back would
 * open every closed modal again.
 */
export const closeNodeModal = (router: AnyRouter) => {
  const match = router.state.matches.findLast(
    ({ routeId }) => routeId === MODAL_ROUTE
  );
  if (!match || closing.has(router)) return;

  const { userId, nodeId } = match.params as {
    userId: string;
    nodeId: string;
  };
  const showPage = () =>
    router.navigate({
      to: PAGE_ROUTE,
      params: { userId, nodeId },
      replace: true,
    });
  const { modalDepth } = router.state.location.state;
  if (!modalDepth || modalDepth > router.history.location.state.__TSR_index) {
    // Opened from elsewhere, so what is before it may be another site.
    void showPage();
    return;
  }

  closing.add(router);
  const stop = router.subscribe('onResolved', ({ toLocation }) => {
    stop();
    closing.delete(router);
    // The first modal of a tab has no page before it to go back to.
    const page = router.buildLocation({
      to: PAGE_ROUTE,
      params: { userId, nodeId },
    }).pathname;
    if (toLocation.pathname.startsWith(`${page}/modal/`)) void showPage();
  });
  router.history.go(-modalDepth);
};
