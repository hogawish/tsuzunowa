import { useEffect } from 'react';

// Two parts of the screen know something about it, and it is said at once.
let isOnDemand = false;
let takesWorkspaces = false;

const tell = () =>
  void window.tsuzunowaMoves
    ?.setReceiving(!isOnDemand, !isOnDemand && takesWorkspaces)
    .catch((error) => {
      console.error('Could not say what can be moved here.', error);
    });

/** Moving needs the whole workspace on this device. */
export const useReceivingPages = (receiving: boolean) =>
  useEffect(() => {
    isOnDemand = !receiving;
    tell();
  }, [receiving]);

/** Whole workspaces are taken as well, also from people who have none here. */
export const useReceivingWorkspaces = () =>
  useEffect(() => {
    takesWorkspaces = true;
    tell();
    return () => {
      takesWorkspaces = false;
    };
  }, []);
