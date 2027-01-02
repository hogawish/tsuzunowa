import {
  Bot,
  DatabaseBackup,
  Server,
  Settings,
  ShieldCheck,
  UserCog,
  type LucideIcon,
} from 'lucide-react';

import { defaultIcons } from '@colanode/ui/lib/assets';

export type ServerAdministrationSection =
  | 'general'
  | 'accounts'
  | 'security'
  | 'agent-access'
  | 'storage-usage'
  | 'backups';

interface ServerAdministrationMenu {
  section: ServerAdministrationSection;
  title: string;
  icon: LucideIcon;
  avatar: string;
}

/** The menus under "Server administration", in the order they are listed. */
export const serverAdministrationMenus: ServerAdministrationMenu[] = [
  {
    section: 'general',
    title: 'General',
    icon: Settings,
    avatar: defaultIcons.settings,
  },
  {
    section: 'accounts',
    title: 'Accounts',
    icon: UserCog,
    avatar: defaultIcons.accounts,
  },
  {
    section: 'security',
    title: 'Security',
    icon: ShieldCheck,
    avatar: defaultIcons.security,
  },
  {
    section: 'agent-access',
    title: 'Agent access',
    icon: Bot,
    avatar: defaultIcons.agents,
  },
  {
    section: 'storage-usage',
    title: 'Storage & usage',
    icon: Server,
    avatar: defaultIcons.server,
  },
  {
    section: 'backups',
    title: 'Backups',
    icon: DatabaseBackup,
    avatar: defaultIcons.storage,
  },
];

export const findServerAdministrationMenu = (section: string) =>
  serverAdministrationMenus.find((menu) => menu.section === section);
