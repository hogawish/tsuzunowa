import '../../../packages/ui/src/styles/globals.css';

import { createRoot } from 'react-dom/client';

import { WorkspaceList } from '@colanode/tauri/components/workspace-list';
import { AppThemeProviderUninitialized } from '@colanode/ui/components/app/app-theme-provider';

createRoot(document.getElementById('root') as HTMLElement).render(
  <AppThemeProviderUninitialized>
    <WorkspaceList />
  </AppThemeProviderUninitialized>
);
