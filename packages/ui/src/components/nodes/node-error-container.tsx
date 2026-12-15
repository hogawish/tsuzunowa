import type { ErrorComponentProps } from '@tanstack/react-router';
import { BadgeAlert } from 'lucide-react';

import { Button } from '@colanode/ui/components/ui/button';

export const NodeErrorContainer = ({ reset }: Partial<ErrorComponentProps>) => {
  return (
    <div className="flex flex-col items-center justify-center h-full p-6 text-center">
      <BadgeAlert className="size-12 mb-4" />
      <h1 className="text-2xl font-semibold tracking-tight">
        Could not open this content
      </h1>
      {reset && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="mt-4"
          onClick={reset}
        >
          Try again
        </Button>
      )}
    </div>
  );
};
