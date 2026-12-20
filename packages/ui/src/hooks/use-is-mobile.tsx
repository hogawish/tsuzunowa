import { useSyncExternalStore } from 'react';

import { useApp } from '@colanode/ui/contexts/app';

const mobileDeviceRegex =
  /Android|iPhone|iPad|iPod|Opera Mini|IEMobile|WPDesktop/i;

export const useIsMobile = (): boolean => {
  const app = useApp();
  const narrowViewport = useSyncExternalStore(
    subscribeToViewport,
    isNarrowViewport,
    () => false
  );

  return (
    app.type === 'mobile' ||
    narrowViewport ||
    mobileDeviceRegex.test(navigator.userAgent)
  );
};

const mobileViewportQuery = '(max-width: 767px)';

const subscribeToViewport = (onChange: () => void) => {
  const media = window.matchMedia(mobileViewportQuery);
  media.addEventListener('change', onChange);
  return () => media.removeEventListener('change', onChange);
};

const isNarrowViewport = () =>
  window.matchMedia(mobileViewportQuery).matches;
