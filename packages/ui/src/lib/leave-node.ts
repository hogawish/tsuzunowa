import type { AnyRouter } from '@tanstack/react-router';

/**
 * Goes on from a node that is no longer there. One that is open in a modal
 * gives way to the page under it, and one that fills the screen to the home
 * page. When neither is open, nothing happens.
 */
export const leaveNode = (router: AnyRouter, userId: string, id: string) => {
  for (const match of router.state.matches.toReversed()) {
    if (
      match.routeId === '/workspace/$userId/$nodeId/modal/$modalNodeId' &&
      match.params.modalNodeId === id
    ) {
      router.navigate({
        to: '/workspace/$userId/$nodeId',
        params: { userId, nodeId: match.params.nodeId },
      });
    }

    if (
      match.routeId === '/workspace/$userId/$nodeId' &&
      match.params.nodeId === id
    ) {
      router.navigate({ to: '/workspace/$userId/home', params: { userId } });
    }
  }
};
