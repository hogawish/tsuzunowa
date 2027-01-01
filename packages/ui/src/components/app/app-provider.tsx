import '@fontsource-variable/noto-serif-jp/index.css';
import '@fontsource-variable/fraunces/full.css';

import { useEffect, useState, useSyncExternalStore } from 'react';

import { AppInitOutput, AppType } from '@colanode/client/types';
import { build } from '@colanode/core';
import { collections } from '@colanode/ui/collections';
import {
  hasCriticalInitialLoadFailure,
  retryInitialLoads,
  subscribeInitialLoadState,
} from '@colanode/ui/collections/initial-load';
import { AppLayout } from '@colanode/ui/components/app/app-layout';
import { AppLoading } from '@colanode/ui/components/app/app-loading';
import { AppReset } from '@colanode/ui/components/app/app-reset';
import { AppStartupError } from '@colanode/ui/components/app/app-startup-error';
import { AppThemeProvider } from '@colanode/ui/components/app/app-theme-provider';
import { RadarProvider } from '@colanode/ui/components/app/radar-provider';
import {
  SyncStatus,
  SyncStatusBar,
} from '@colanode/ui/components/ui/sync-status';
import { AppContext } from '@colanode/ui/contexts/app';
import { makeUpLeftChanges } from '@colanode/ui/lib/left-changes';

interface AppProviderProps {
  type: AppType;
}

export const AppProvider = ({ type }: AppProviderProps) => {
  const [initOutput, setInitOutput] = useState<AppInitOutput | null>(null);

  const criticalFailure = useSyncExternalStore(
    subscribeInitialLoadState,
    hasCriticalInitialLoadFailure
  );
  const displayOutput =
    initOutput === 'success' && criticalFailure ? 'error' : initOutput;

  useEffect(() => {
    console.log(`Tsuzunowa | Version: ${build.version} | SHA: ${build.sha}`);

    window.colanode.markRenderStage?.('provider-mounted');
    let active = true;
    let stopMakingUp = () => {};
    const timer = setTimeout(() => {
      if (active) {
        window.colanode.markRenderStage?.('provider-timeout');
        setInitOutput('error');
      }
    }, 20_000);
    const initialize = async () => {
      try {
        const output = await window.colanode.init();
        if (output === 'success') {
          if (active) stopMakingUp = makeUpLeftChanges();
          window.colanode.markRenderStage?.('preload-start');
          await collections.preload();
          window.colanode.markRenderStage?.('preload-end');
        }
        if (active) setInitOutput(output);
      } catch (error) {
        window.colanode.markRenderStage?.('provider-error');
        console.error('Tsuzunowa | Error opening workspace', error);
        if (active) setInitOutput('error');
      } finally {
        clearTimeout(timer);
      }
    };
    void initialize();
    return () => {
      active = false;
      stopMakingUp();
      clearTimeout(timer);
    };
  }, []);

  return (
    <AppContext.Provider value={{ type }}>
      <AppThemeProvider init={displayOutput}>
        {type === 'web' &&
          (displayOutput === null || displayOutput === 'error') && (
            <div className="absolute inset-x-0 top-0 z-20">
              <SyncStatusBar>
                <SyncStatus
                  connection="checking"
                  workspaceState={displayOutput === null ? 'opening' : 'failed'}
                />
              </SyncStatusBar>
            </div>
          )}
        {displayOutput === null && <AppLoading />}
        {displayOutput === 'reset' && <AppReset />}
        {displayOutput === 'error' && (
          <AppStartupError
            retry={criticalFailure ? retryInitialLoads : undefined}
          />
        )}
        {displayOutput === 'success' && (
          <RadarProvider>
            <AppLayout type={type} />
          </RadarProvider>
        )}
      </AppThemeProvider>
    </AppContext.Provider>
  );
};
