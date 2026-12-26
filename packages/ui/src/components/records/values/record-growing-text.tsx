import type { ComponentProps } from 'react';

import { Textarea } from '@colanode/ui/components/ui/textarea';
import { cn } from '@colanode/ui/lib/utils';

/** A box to type in that is always as high as its text. */
export const RecordGrowingText = ({
  value,
  className,
  ...props
}: Omit<ComponentProps<typeof Textarea>, 'value'> & { value: string }) => (
  // The hidden copy of the text gives the box its height, in browsers that
  // cannot size a text box by themselves too. It is also what an exported
  // page shows, since boxes to type in are left out there.
  <div className={cn('grid grid-cols-1 text-sm leading-6', className)}>
    <p
      aria-hidden
      className="invisible col-start-1 row-start-1 min-w-0 break-words whitespace-pre-wrap"
    >
      {value}{' '}
    </p>
    <Textarea
      rows={1}
      value={value}
      className="col-start-1 row-start-1 min-h-0 cursor-pointer resize-none overflow-hidden rounded-none border-none p-0 text-sm leading-6 shadow-none focus-visible:cursor-text md:leading-6 dark:bg-transparent"
      {...props}
    />
  </div>
);
