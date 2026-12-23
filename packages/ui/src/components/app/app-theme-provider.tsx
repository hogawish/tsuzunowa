import { and, eq, not, useLiveQuery } from '@tanstack/react-db';
import { type AnyRouter, useRouterState } from '@tanstack/react-router';
import { useLayoutEffect, useRef, useState } from 'react';

import { AppInitOutput, ThemeColor, ThemeMode } from '@colanode/client/types';
import { collections } from '@colanode/ui/collections';
import { DelayedComponent } from '@colanode/ui/components/ui/delayed-component';
import { Spinner } from '@colanode/ui/components/ui/spinner';
import { ThemeContext, useTheme } from '@colanode/ui/contexts/theme';
import { useMetadata } from '@colanode/ui/hooks/use-metadata';
import { useSystemTheme } from '@colanode/ui/hooks/use-system-theme';
import { whenIntroductionFontReady } from '@colanode/ui/lib/appearance-font-loader';
import {
  APPEARANCE_FONT_KEY,
  resolveAppearanceFont,
  APPEARANCE_THEME_KEY,
  AppearanceTheme,
  getThemeVariables,
  resolveAppearanceTheme,
} from '@colanode/ui/lib/themes';

const useApplyTheme = (
  mode: ThemeMode,
  color?: ThemeColor,
  appearance: AppearanceTheme = 'classic'
) => {
  useLayoutEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }

    const htmlElement = document.documentElement;
    const themeVariables = getThemeVariables(mode, color, appearance);

    htmlElement.classList.toggle('dark', mode === 'dark');
    htmlElement.classList.toggle('theme-tsuzunowa', appearance === 'tsuzunowa');
    Object.entries(themeVariables).forEach(([key, value]) => {
      htmlElement.style.setProperty(key, value);
    });

    return () => {
      htmlElement.classList.remove('dark', 'theme-tsuzunowa');
      Object.keys(themeVariables).forEach((key) => {
        htmlElement.style.removeProperty(key);
      });
    };
  }, [mode, color, appearance]);
};

// On a fast connection the files arrive in about this time, and a screen that
// comes and goes at once is only a flicker.
const LOADING_SCREEN_DELAY_MS = 300;

const ThemeLoadingScreen = ({ loading }: { loading: boolean }) => (
  <div role="status">
    {loading && (
      <DelayedComponent delay={LOADING_SCREEN_DELAY_MS}>
        <div className="fixed inset-0 z-[9999] flex items-center justify-center gap-3 bg-background text-foreground">
          <Spinner aria-hidden="true" className="size-5" />
          Loading theme…
        </div>
      </DelayedComponent>
    )}
  </div>
);

const AccountTheme = ({
  accountId,
  domain,
}: {
  accountId?: string;
  domain?: string;
}) => {
  const { mode, color } = useTheme();
  const [font] = useMetadata(accountId, APPEARANCE_FONT_KEY);
  const selectedFont = accountId ? resolveAppearanceFont(font) : 'system';
  const opened = useRef(false);
  const [loading, setLoading] = useState(false);
  useLayoutEffect(() => {
    const change = opened.current;
    opened.current = true;
    if (selectedFont !== 'introduction') return;

    const root = document.documentElement;
    const apply = () => root.classList.add('font-introduction');
    // A page that opens with this font has nothing better to show meanwhile.
    // A page already on screen keeps its font until the new one is ready.
    let cancel: (() => void) | undefined;
    if (change) {
      setLoading(true);
      cancel = whenIntroductionFontReady(() => {
        apply();
        setLoading(false);
      });
    } else {
      apply();
    }
    return () => {
      cancel?.();
      setLoading(false);
      root.classList.remove('font-introduction');
    };
  }, [selectedFont]);
  const [appearance] = useMetadata(accountId, APPEARANCE_THEME_KEY);
  const server = useLiveQuery(
    (q) => {
      if (!domain) return;
      return q
        .from({ servers: collections.servers })
        .where(({ servers }) => eq(servers.domain, domain))
        .select(({ servers }) => ({
          domain: servers.domain,
          theme: servers.attributes.appearance?.theme,
        }))
        .findOne();
    },
    [domain]
  ).data;
  useApplyTheme(
    mode,
    color,
    resolveAppearanceTheme(
      appearance,
      domain && server?.domain === domain ? server.theme : undefined
    )
  );
  return <ThemeLoadingScreen loading={loading} />;
};

export const AppClassicTheme = () => {
  const { mode, color } = useTheme();
  useApplyTheme(mode, color);
  return null;
};

// Use the active router, not the last-visited workspace metadata. Desktop keeps
// background tabs mounted and only the active tab may choose the root theme.
export const AppRouteTheme = ({
  activeRouter,
}: {
  activeRouter: AnyRouter;
}) => {
  const userId = useRouterState({
    router: activeRouter,
    select: ({ matches }) => {
      const value = matches.find(
        (match) => match.routeId === '/workspace/$userId'
      )?.params.userId;
      return typeof value === 'string' ? value : undefined;
    },
  });
  const createAccountId = useRouterState({
    router: activeRouter,
    select: ({ matches }) => {
      const value = matches.find((match) => match.routeId === '/create')
        ?.loaderData?.accountId;
      return typeof value === 'string' ? value : undefined;
    },
  });

  const workspace = useLiveQuery(
    (q) => {
      if (!userId) return;
      return q
        .from({ workspaces: collections.workspaces })
        .where(({ workspaces }) => eq(workspaces.userId, userId))
        .select(({ workspaces }) => ({
          userId: workspaces.userId,
          accountId: workspaces.accountId,
          localAvailable: workspaces.localAvailable,
        }))
        .findOne();
    },
    [userId]
  ).data;

  const accountId =
    userId && workspace?.userId === userId && workspace.localAvailable !== false
      ? workspace.accountId
      : createAccountId;
  const account = useLiveQuery(
    (q) => {
      if (!accountId) return;
      return q
        .from({ accounts: collections.accounts })
        .where(({ accounts }) =>
          and(eq(accounts.id, accountId), not(eq(accounts.token, '')))
        )
        .select(({ accounts }) => ({
          id: accounts.id,
          server: accounts.server,
          localAvailable: accounts.localAvailable,
        }))
        .findOne();
    },
    [accountId]
  ).data;

  const signedInAccountId =
    accountId && account?.id === accountId && account.localAvailable !== false
      ? account.id
      : undefined;

  return (
    <AccountTheme
      key={signedInAccountId ?? 'classic'}
      accountId={signedInAccountId}
      domain={signedInAccountId ? account?.server : undefined}
    />
  );
};

const AppThemeProviderInitialized = ({
  children,
}: {
  children: React.ReactNode;
}) => {
  const systemTheme = useSystemTheme();

  const [themeMode] = useMetadata<ThemeMode>('app', 'theme.mode');
  const [themeColor] = useMetadata<ThemeColor>('app', 'theme.color');

  const resolvedThemeMode = themeMode ?? systemTheme;

  return (
    <ThemeContext.Provider
      value={{ mode: resolvedThemeMode, color: themeColor }}
    >
      {children}
    </ThemeContext.Provider>
  );
};

export const AppThemeProviderUninitialized = ({
  children,
}: {
  children: React.ReactNode;
}) => {
  const systemTheme = useSystemTheme();
  useApplyTheme(systemTheme, undefined);

  return (
    <ThemeContext.Provider value={{ mode: systemTheme, color: undefined }}>
      {children}
    </ThemeContext.Provider>
  );
};

export const AppThemeProvider = ({
  children,
  init,
}: {
  children: React.ReactNode;
  init: AppInitOutput | null;
}) => {
  if (init !== 'success') {
    return (
      <AppThemeProviderUninitialized>{children}</AppThemeProviderUninitialized>
    );
  }

  return <AppThemeProviderInitialized>{children}</AppThemeProviderInitialized>;
};
