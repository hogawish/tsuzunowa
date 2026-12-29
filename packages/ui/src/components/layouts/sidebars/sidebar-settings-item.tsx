import {
  UnreadBadge,
  UnreadBadgeProps,
} from '@colanode/ui/components/ui/unread-badge';
import { cn } from '@colanode/ui/lib/utils';

interface SidebarSettingsItemProps {
  title: string;
  icon: React.FC<React.SVGProps<SVGSVGElement>>;
  unreadBadge?: UnreadBadgeProps;
  isActive?: boolean;
}

export const SidebarSettingsItem = ({
  title,
  icon: Icon,
  unreadBadge,
  isActive,
}: SidebarSettingsItemProps) => {
  return (
    <div
      className={cn(
        'sidebar-row text-sm flex h-7 items-center gap-2 overflow-hidden rounded-md px-2 text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground cursor-pointer',
        isActive &&
          'sidebar-current bg-sidebar-accent text-sidebar-accent-foreground font-medium'
      )}
    >
      <Icon className="size-4 shrink-0" />
      <span className="min-w-0 grow truncate text-left">{title}</span>
      {unreadBadge && (
        <UnreadBadge className="absolute top-0 right-0" {...unreadBadge} />
      )}
    </div>
  );
};
