/**
 * The app that holds workspaces on a device. There is one for Windows only,
 * and this is the only place that says so.
 */
export const hasDesktopApp = () => /\bWindows\b/.test(navigator.userAgent);

export const desktopAppElsewhere =
  'This needs the Tsuzunowa app for Windows. Open this page on a Windows PC to create one there.';

/** The app shows its first screen. It is given nothing of this page. */
export const DESKTOP_APP_LINK = 'tsuzunowa:start';

/** Whether this page is in the window of the app, so that it is installed. */
export const isInDesktopApp = () => window.tsuzunowaMoves !== undefined;
