import type { AppService } from '@colanode/client/services/app-service';

// Appearance writes are optimistic. Order both saves and resets with logout
// and reject queued work that belongs to a previous sign-in.
export const runMetadataWrite = async (
  app: AppService,
  { namespace: id, key }: { namespace: string; key: string },
  persist: () => Promise<{ success: boolean }>
) => {
  if (key !== 'theme.font' && key !== 'theme.appearance') return persist();
  const sessions = app.accountSessions;
  const revision = sessions.capture();
  if (!app.getAccount(id)?.token) return { success: false };
  return sessions.run(id, async () => {
    if (!sessions.isCurrent(id, revision) || !app.getAccount(id)?.token)
      return { success: false };
    return persist();
  });
};
