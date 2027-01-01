import type { AnyRouter } from '@tanstack/react-router';

import { closeNodeModal } from '@colanode/ui/lib/node-modal';

/**
 * Goes on from a node that is no longer there. One that is open in a modal
 * gives way to the page under it, and one that fills the screen to the home
 * page. When neither is open, nothing happens. Back does not lead to it.
 * Returns whether it filled the screen.
 */
export const leaveNode = (router: AnyRouter, userId: string, id: string) => {
  let filledScreen = false;
  for (const match of router.state.matches.toReversed()) {
    if (
      match.routeId === '/workspace/$userId/$nodeId/modal/$modalNodeId' &&
      match.params.modalNodeId === id
    ) {
      closeNodeModal(router);
    }

    if (
      match.routeId === '/workspace/$userId/$nodeId' &&
      match.params.nodeId === id
    ) {
      filledScreen = true;
      router.navigate({
        to: '/workspace/$userId/home',
        params: { userId },
        replace: true,
      });
    }
  }
  return filledScreen;
};
