import '../../../packages/ui/src/styles/globals.css';

import { createRoot } from 'react-dom/client';

import { Libraries } from '@colanode/tauri/components/libraries';
import { invoke } from '@colanode/tauri/services/host';
import { startApp } from '@colanode/tauri/services/start';
import { App } from '@colanode/ui';
import { AppLoading } from '@colanode/ui/components/app/app-loading';
import { AppStartupError } from '@colanode/ui/components/app/app-startup-error';
import { AppThemeProviderUninitialized } from '@colanode/ui/components/app/app-theme-provider';
import { DeviceWorkspaceLine } from '@colanode/ui/components/libraries/device-workspace-mark';
import { registerOneNote } from '@colanode/ui/lib/transfer/onenote';

registerOneNote((request) => invoke('onenote', { request }));
const root = createRoot(document.getElementById('root') as HTMLElement);
const show = (children: React.ReactNode) =>
  root.render(
    <AppThemeProviderUninitialized>{children}</AppThemeProviderUninitialized>
  );

show(<AppLoading />);
startApp().then(
  (app) => {
    if (app.opened)
      root.render(
        <>
          <DeviceWorkspaceLine />
          <App type="desktop" />
        </>
      );
    else show(<Libraries app={app} />);
  },
  (error) => {
    console.error('The app could not start.', error);
    show(<AppStartupError />);
  }
);
