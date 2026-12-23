import { Check, Laptop, Moon, Sun } from 'lucide-react';
import { type CSSProperties, useId, useRef } from 'react';
import { toast } from 'sonner';

import { ThemeColor, ThemeMode } from '@colanode/client/types';
import { AppAppearanceBreadcrumb } from '@colanode/ui/components/app/app-appearance-breadcrumb';
import { Container } from '@colanode/ui/components/layouts/containers/container';
import { Button } from '@colanode/ui/components/ui/button';
import { Separator } from '@colanode/ui/components/ui/separator';
import { useServer } from '@colanode/ui/contexts/server';
import { useTheme } from '@colanode/ui/contexts/theme';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useMetadata } from '@colanode/ui/hooks/use-metadata';
import { useMutation } from '@colanode/ui/hooks/use-mutation';
import {
  DEFAULT_ROWS_PER_PAGE,
  METADATA_ROWS_PER_PAGE_KEY,
  ROWS_PER_PAGE_OPTIONS,
  isRowsPerPage,
} from '@colanode/ui/hooks/use-rows-per-page';
import {
  APPEARANCE_FONT_KEY,
  AppearanceFont,
  resolveAppearanceFont,
  APPEARANCE_THEME_KEY,
  AppearanceTheme,
  getThemeVariables,
  resolveAppearanceTheme,
} from '@colanode/ui/lib/themes';
import { cn } from '@colanode/ui/lib/utils';

interface ThemeModeOption {
  key: string;
  value: ThemeMode | null;
  label: string;
  icon: typeof Laptop;
  title: string;
}

const themeModeOptions: ThemeModeOption[] = [
  {
    key: 'system',
    value: null,
    label: 'System',
    icon: Laptop,
    title: 'Follow system',
  },
  {
    key: 'light',
    value: 'light',
    label: 'Light',
    icon: Sun,
    title: 'Light theme',
  },
  {
    key: 'dark',
    value: 'dark',
    label: 'Dark',
    icon: Moon,
    title: 'Dark theme',
  },
];

const themeColorOptions = [
  { value: 'default', label: 'Default', color: 'oklch(0.205 0 0)' },
  { value: 'blue', label: 'Blue', color: 'oklch(0.623 0.214 259.815)' },
  { value: 'red', label: 'Red', color: 'oklch(0.637 0.237 25.331)' },
  { value: 'rose', label: 'Rose', color: 'oklch(0.645 0.246 16.439)' },
  { value: 'orange', label: 'Orange', color: 'oklch(0.705 0.213 47.604)' },
  { value: 'green', label: 'Green', color: 'oklch(0.723 0.219 149.579)' },
  { value: 'yellow', label: 'Yellow', color: 'oklch(0.795 0.184 86.047)' },
  { value: 'violet', label: 'Violet', color: 'oklch(0.606 0.25 292.717)' },
];

const appearanceOptions = [
  {
    value: 'classic',
    label: 'Classic',
    description: 'Original workspace design',
  },
  {
    value: 'tsuzunowa',
    label: 'Tsuzunowa',
    description: 'Paper, navy and orange',
  },
] as const;

const ThemePreview = ({ appearance }: { appearance: AppearanceTheme }) => {
  const { mode, color } = useTheme();
  const isTsuzunowa = appearance === 'tsuzunowa';

  return (
    <div
      aria-hidden="true"
      className="grid aspect-[2/1] w-full grid-cols-[1fr_2fr] overflow-hidden rounded-md border border-border bg-background text-foreground"
      style={getThemeVariables(mode, color, appearance) as CSSProperties}
    >
      <div className="space-y-2 border-r bg-sidebar p-2 sm:p-3">
        <div className="truncate text-[11px] font-semibold text-sidebar-foreground">
          Workspace
        </div>
        <div
          className="flex h-5 items-center gap-1 rounded-sm px-1"
          style={{
            backgroundColor: isTsuzunowa
              ? 'var(--selection)'
              : 'var(--sidebar-accent)',
            borderInlineStart: isTsuzunowa
              ? '3px solid var(--focus)'
              : undefined,
          }}
        >
          <div className="size-2 shrink-0 rounded-sm bg-sidebar-foreground" />
          <span className="truncate text-[10px] font-medium text-sidebar-foreground">
            Notes
          </span>
        </div>
        <div className="truncate text-[10px] text-muted-foreground">Tasks</div>
        <div className="truncate text-[10px] text-muted-foreground">
          Archive
        </div>
      </div>
      <div className="space-y-2 p-3 sm:p-4">
        <div
          className="truncate text-sm font-semibold leading-tight"
          style={{ color: isTsuzunowa ? 'var(--focus)' : 'var(--foreground)' }}
        >
          Project notes
        </div>
        <div className="h-1.5 w-5/6 rounded-sm bg-muted-foreground" />
        <div className="h-1.5 w-3/4 rounded-sm bg-muted-foreground" />
        <div
          className="grid grid-cols-2 gap-1 border-t-2 pt-2"
          style={{
            borderColor: isTsuzunowa ? 'var(--thread)' : 'var(--border)',
          }}
        >
          <div className="h-6 rounded-sm border bg-card" />
          <div className="h-6 rounded-sm border bg-card" />
        </div>
      </div>
    </div>
  );
};

const AppearanceThemeOptions = ({ accountId }: { accountId: string }) => {
  const [savedAppearance] = useMetadata<string>(
    accountId,
    APPEARANCE_THEME_KEY
  );
  const serverTheme = resolveAppearanceTheme(
    useServer().attributes?.appearance?.theme
  );
  const appearance =
    savedAppearance === 'classic' || savedAppearance === 'tsuzunowa'
      ? savedAppearance
      : undefined;
  const { mutate, isPending } = useMutation();
  const saving = useRef(false);

  const setAppearance = async (value?: AppearanceTheme) => {
    if (saving.current || value === appearance) return;
    saving.current = true;
    try {
      await mutate({
        input:
          value === undefined
            ? {
                type: 'metadata.delete',
                namespace: accountId,
                key: APPEARANCE_THEME_KEY,
              }
            : {
                type: 'metadata.update',
                namespace: accountId,
                key: APPEARANCE_THEME_KEY,
                value: JSON.stringify(value),
              },
        onSuccess: (result) => {
          if (!result.success) toast.error('Could not save theme.');
        },
        onError: ({ message }) => toast.error(message),
      });
    } finally {
      saving.current = false;
    }
  };

  return (
    <div className="space-y-3">
      <h3 className="text-sm font-medium">Theme</h3>
      <div
        role="group"
        aria-label="Theme"
        aria-busy={isPending}
        className="grid grid-cols-1 gap-3 sm:grid-cols-2 max-w-2xl"
      >
        <Button
          type="button"
          variant="outline"
          className="sm:col-span-2 justify-start"
          aria-pressed={appearance === undefined}
          disabled={isPending}
          onClick={() => void setAppearance()}
        >
          {appearance === undefined && <Check aria-hidden="true" />}
          Use server default (
          {serverTheme === 'tsuzunowa' ? 'Tsuzunowa' : 'Classic'})
        </Button>
        {appearanceOptions.map((option) => {
          const isActive = appearance === option.value;
          return (
            <button
              key={option.value}
              type="button"
              aria-pressed={isActive}
              disabled={isPending}
              onClick={() => void setAppearance(option.value)}
              className={cn(
                'relative cursor-pointer rounded-lg border bg-background p-3 text-left focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-wait',
                isActive && 'ring-1 ring-ring border-primary'
              )}
            >
              <ThemePreview appearance={option.value} />
              <div className="mt-3 flex items-center justify-between gap-2">
                <span className="text-sm font-medium">{option.label}</span>
                {isActive && (
                  <Check aria-hidden="true" className="size-4 text-primary" />
                )}
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                {option.description}
              </p>
            </button>
          );
        })}
      </div>
      {isPending && (
        <p role="status" className="text-sm text-muted-foreground">
          Saving theme…
        </p>
      )}
      <p className="text-sm text-muted-foreground">
        This theme applies to all workspaces for your account on this device.
      </p>
    </div>
  );
};

// The font is stored through the metadata collection, like the theme mode,
// the accent colour and the rows setting below. The collection applies the
// choice at once and writes to the database behind it, so the control never
// waits for the worker: a busy worker used to hold this select for as long as
// it took to answer, and the font only changed when it did.
const AppearanceFontOptions = ({ accountId }: { accountId: string }) => {
  const descriptionId = useId();
  const [saved, setFont] = useMetadata<AppearanceFont>(
    accountId,
    APPEARANCE_FONT_KEY
  );
  const font = resolveAppearanceFont(saved);
  return (
    <div className="max-w-2xl space-y-2">
      <label className="block text-sm font-medium">
        Font
        <select
          className="mt-2 block w-full rounded-md border border-input bg-background px-3 py-2 text-sm focus-visible:ring-2 focus-visible:ring-ring"
          aria-describedby={descriptionId}
          value={font}
          onChange={(event) => {
            setFont(resolveAppearanceFont(event.target.value));
          }}
        >
          <option value="introduction">
            Noto Serif JP &amp; Fraunces (default)
          </option>
          <option value="system">Device sans-serif</option>
        </select>
      </label>
      <p id={descriptionId} className="text-sm text-muted-foreground">
        {font === 'system'
          ? 'Use your device’s default sans-serif font.'
          : 'Use Noto Serif JP for body text and Japanese headings, and Fraunces for Latin headings.'}{' '}
        This choice applies to this account on this device.
      </p>
    </div>
  );
};

export const AppAppearanceContainer = () => {
  const { accountId } = useWorkspace();
  const [themeMode, setThemeMode] = useMetadata('app', 'theme.mode');
  const [themeColor, setThemeColor] = useMetadata('app', 'theme.color');
  const [rowsPerPage, setRowsPerPage] = useMetadata<number>(
    'app',
    METADATA_ROWS_PER_PAGE_KEY
  );

  return (
    <Container type="full" breadcrumb={<AppAppearanceBreadcrumb />}>
      <div className="max-w-4xl space-y-8">
        <div>
          <h2 className="text-2xl font-semibold tracking-tight">Appearance</h2>
          <Separator className="mt-3" />
        </div>

        <AppearanceThemeOptions key={accountId} accountId={accountId} />
        <AppearanceFontOptions
          key={'font-' + accountId}
          accountId={accountId}
        />

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          {themeModeOptions.map((option) => {
            const isActive =
              option.value === null ? !themeMode : themeMode === option.value;
            const Icon = option.icon;

            return (
              <Button
                key={option.key}
                variant="outline"
                onClick={() => {
                  setThemeMode(option.value ?? undefined);
                }}
                className={cn(
                  'h-10 w-full justify-start gap-2 relative',
                  isActive && 'ring-1 ring-ring border-primary'
                )}
                title={option.title}
              >
                <Icon className="size-5" />
                {option.label}
                {isActive && (
                  <Check className="size-5 absolute -top-2 -right-2 text-background bg-primary rounded-full p-0.5" />
                )}
              </Button>
            );
          })}
        </div>

        <div>
          <h2 className="text-2xl font-semibold tracking-tight">Color</h2>
          <Separator className="mt-3" />
        </div>
        <div className="grid grid-cols-1 md:grid-cols-4 gap-3 max-w-2xl">
          {themeColorOptions.map((option) => {
            const isDefault = option.value === 'default';
            const isActive = isDefault
              ? !themeColor
              : themeColor === option.value;

            return (
              <Button
                key={option.value}
                variant="outline"
                onClick={() => {
                  if (isDefault) {
                    setThemeColor(undefined);
                  } else {
                    setThemeColor(option.value as ThemeColor);
                  }
                }}
                className={cn(
                  'h-10 justify-start gap-3 text-left relative',
                  isActive && 'ring-1 ring-ring border-primary'
                )}
                title={option.label}
              >
                <div
                  className="size-5 rounded-full border border-border/50 shrink-0"
                  style={{
                    backgroundColor: isDefault
                      ? 'var(--focus, oklch(0.205 0 0))'
                      : option.color,
                  }}
                />
                {option.label}
                {isActive && (
                  <Check className="size-5 absolute -top-2 -right-2 text-background bg-primary rounded-full p-0.5" />
                )}
              </Button>
            );
          })}
        </div>

        <div>
          <h2 className="text-2xl font-semibold tracking-tight">Rows</h2>
          <Separator className="mt-3" />
        </div>
        <div className="max-w-2xl space-y-2">
          <p className="text-sm text-muted-foreground">
            How many rows a database view reads before you scroll for more. A
            page can hold several views, so a smaller number opens it sooner. A
            view can be set to its own number from its settings.
          </p>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            {ROWS_PER_PAGE_OPTIONS.map((option) => {
              const isActive = isRowsPerPage(rowsPerPage)
                ? rowsPerPage === option
                : option === DEFAULT_ROWS_PER_PAGE;

              return (
                <Button
                  key={option}
                  variant="outline"
                  onClick={() => {
                    setRowsPerPage(
                      option === DEFAULT_ROWS_PER_PAGE ? undefined : option
                    );
                  }}
                  className={cn(
                    'h-10 justify-start gap-3 text-left relative',
                    isActive && 'ring-1 ring-ring border-primary'
                  )}
                  title={`${option} rows`}
                >
                  {option}
                  {isActive && (
                    <Check className="size-5 absolute -top-2 -right-2 text-background bg-primary rounded-full p-0.5" />
                  )}
                </Button>
              );
            })}
          </div>
        </div>
      </div>
    </Container>
  );
};
