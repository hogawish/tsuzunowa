import { useApp } from '@colanode/ui/contexts/app';

export const useStorageTitle = () =>
  useApp().type === 'web' ? 'Browser storage' : 'Device storage';
