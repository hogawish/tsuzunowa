import { getSelectOptionColorClass } from '@colanode/ui/lib/databases';
import { cn } from '@colanode/ui/lib/utils';

interface SelectOptionBadgeProps {
  name: string;
  color: string;
  /** Show a long name in full, on as many lines as it takes. */
  wrap?: boolean;
}

export const SelectOptionBadge = ({
  name,
  color,
  wrap,
}: SelectOptionBadgeProps) => {
  return (
    <div
      className={cn(
        'inline-flex items-center rounded-md border px-1 py-0.5 text-xs',
        wrap ? 'max-w-full wrap-anywhere' : 'line-clamp-1 w-max',
        'transition-colors focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2',
        getSelectOptionColorClass(color)
      )}
    >
      {name}
    </div>
  );
};
