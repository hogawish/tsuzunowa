import { Check, Globe, Laptop, Plus, Settings2 } from 'lucide-react';
import { ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { type Colors, showColors } from '@colanode/tauri/services/colors';
import { invoke } from '@colanode/tauri/services/host';
import { AvatarFallback } from '@colanode/ui/components/avatars/avatar-fallback';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from '@colanode/ui/components/ui/context-menu';
import { UnreadBadge } from '@colanode/ui/components/ui/unread-badge';
import {
  deviceWorkspace,
  serverWorkspace,
} from '@colanode/ui/lib/workspace-names';
import type { ShellWorkspace } from '@colanode/ui/window';

type State = {
  libraries: { id: string; name: string }[];
  servers: {
    id: string;
    origin: string;
    /** What it told when it was open last. A server may never have. */
    said: {
      isSignedIn: boolean;
      workspaces: ShellWorkspace[];
      canCreate: boolean;
      open: string | null;
    } | null;
  }[];
  /** What the window shows now: one of the two, or the first screen. */
  library: string | null;
  server: string | null;
  colors: Colors;
};

type To =
  | { kind: 'create' }
  | { kind: 'manage' }
  | { kind: 'library'; id: string }
  | {
      kind: 'server';
      id: string;
      userId?: string;
      creates?: boolean;
      inNewWindow?: boolean;
    };

const go = (to: To) =>
  void invoke('list_go', { to }).catch((error) =>
    console.error('Could not go there.', error)
  );

declare global {
  interface Window {
    /** Called by the app when the list is opened, or something in it changed. */
    refresh?: () => void;
  }
}

/** Workspaces on this device and on servers, next to each other. */
export const WorkspaceList = () => {
  const [state, setState] = useState<State>();
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    window.refresh = () =>
      void invoke<State>('list_state').then(
        (next) => {
          showColors(next.colors);
          setState(next);
        },
        (error) => console.error('Could not read the list.', error)
      );
    window.refresh();
    return () => {
      delete window.refresh;
    };
  }, []);

  // The window is as high as what is in it, and is shown from then on.
  useLayoutEffect(() => {
    if (state && list.current)
      // With the line around it.
      void invoke('list_fit', { height: list.current.offsetHeight + 2 });
  }, [state]);

  const move = (step: number) => {
    const all = [
      ...(list.current?.querySelectorAll<HTMLElement>('button') ?? []),
    ];
    const at = all.indexOf(document.activeElement as HTMLElement);
    const next = at < 0 && step < 0 ? all.length - 1 : at + step;
    all[(next + all.length) % all.length]?.focus();
  };

  if (!state) return null;
  return (
    <main
      className="h-screen overflow-y-auto border bg-popover text-popover-foreground select-none"
      onKeyDown={(event) => {
        if (event.key === 'Escape') void invoke('list_close');
        else if (event.key === 'ArrowDown') move(1);
        else if (event.key === 'ArrowUp') move(-1);
        else return;
        event.preventDefault();
      }}
    >
      <div ref={list} className="p-1.5 pb-2 text-sm">
        <Section
          icon={<Laptop className="size-4" />}
          title={deviceWorkspace.many}
          color="text-device-mark"
          meaning={deviceWorkspace.meaning}
          action={
            <New
              label={`New ${deviceWorkspace.inText}`}
              onClick={() => go({ kind: 'create' })}
            />
          }
        >
          {state.libraries.map(({ id, name }) => (
            <Row
              key={id}
              id={id}
              name={name}
              isOpen={id === state.library}
              onClick={() => go({ kind: 'library', id })}
            />
          ))}
        </Section>
        <hr className="my-2" />
        <Section
          icon={<Globe className="size-4" />}
          title={serverWorkspace.many}
          color="text-server-mark"
          meaning={serverWorkspace.meaning}
        >
          {state.servers.map((server) => (
            <Server
              key={server.id}
              server={server}
              isOpen={server.id === state.server}
            />
          ))}
        </Section>
        <hr className="my-2" />
        <button
          className="flex w-full items-center gap-2 rounded-md p-2 text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:bg-accent"
          onClick={() => go({ kind: 'manage' })}
        >
          <Settings2 className="size-4" />
          Manage workspaces…
        </button>
      </div>
    </main>
  );
};

const Section = ({
  icon,
  title,
  color,
  meaning,
  action,
  children,
}: {
  icon: ReactNode;
  title: string;
  color: string;
  meaning: string;
  action?: ReactNode;
  children: ReactNode;
}) => (
  <section aria-label={title}>
    <div className="flex items-start gap-2 px-2 pt-1.5 pb-1">
      <div className="min-w-0 flex-1">
        <h2 className={`flex items-center gap-1.5 font-semibold ${color}`}>
          {icon}
          {title}
        </h2>
        <p className="text-xs text-muted-foreground">{meaning}</p>
      </div>
      {action}
    </div>
    {children}
  </section>
);

const Server = ({
  server: { id, origin, said },
  isOpen,
}: {
  server: State['servers'][number];
  isOpen: boolean;
}) => {
  const host = origin.replace('https://', '');
  const open = (more?: { userId?: string; creates?: boolean }) =>
    go({ kind: 'server', id, ...more });
  return (
    <div role="group" aria-label={host}>
      <div className="flex items-center gap-2 px-2 pt-1.5">
        <p className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
          {host}
        </p>
        {said?.canCreate && (
          <New
            label={`New workspace on ${host}`}
            onClick={() => open({ creates: true })}
          />
        )}
      </div>
      {said?.workspaces.map((workspace) => (
        <ContextMenu key={workspace.userId}>
          <ContextMenuTrigger asChild>
            <div>
              <Row
                id={workspace.id}
                name={workspace.name}
                isOpen={isOpen && said.open === workspace.userId}
                unread={workspace}
                onClick={() => open({ userId: workspace.userId })}
              />
            </div>
          </ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem
              onSelect={() =>
                go({
                  kind: 'server',
                  id,
                  userId: workspace.userId,
                  inNewWindow: true,
                })
              }
            >
              Open in new window
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      ))}
      {!said?.workspaces.length && (
        <button
          className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left outline-none hover:bg-accent focus-visible:bg-accent"
          onClick={() => open()}
        >
          <Globe className="mx-2 size-4" />
          <span className="flex-1">
            {/* An older server says nothing, and nor does a new one yet. */}
            {said && !said.isSignedIn ? 'Sign in' : 'Open'}
          </span>
          {isOpen && <Check className="size-4" />}
        </button>
      )}
    </div>
  );
};

const New = ({ label, onClick }: { label: string; onClick: () => void }) => (
  <button
    aria-label={label}
    className="flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-xs text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:bg-accent"
    onClick={onClick}
  >
    <Plus className="size-3.5" />
    New
  </button>
);

const Row = ({
  id,
  name,
  isOpen,
  unread,
  onClick,
}: {
  id: string;
  name: string;
  isOpen: boolean;
  unread?: Pick<ShellWorkspace, 'unread' | 'hasUnread'>;
  onClick: () => void;
}) => (
  <button
    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left outline-none hover:bg-accent focus-visible:bg-accent"
    aria-current={isOpen || undefined}
    onClick={onClick}
  >
    <AvatarFallback id={id} name={name} className="size-8 rounded-lg" />
    <span className="flex-1 truncate">{name}</span>
    {isOpen ? (
      <Check className="size-4" />
    ) : (
      unread && <UnreadBadge count={unread.unread} unread={unread.hasUnread} />
    )}
  </button>
);
