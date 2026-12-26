import { ExternalLink } from 'lucide-react';

import {
  isValidUrl,
  StringFieldValue,
  UrlFieldAttributes,
} from '@colanode/core';
import { RecordValueInput } from '@colanode/ui/components/records/values/record-value-input';
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from '@colanode/ui/components/ui/hover-card';
import { useRecord } from '@colanode/ui/contexts/record';
import { useRecordField } from '@colanode/ui/hooks/use-record-field';
import { cn } from '@colanode/ui/lib/utils';

interface RecordUrlValueProps {
  field: UrlFieldAttributes;
  readOnly?: boolean;
  wrap?: boolean;
}

export const RecordUrlValue = ({
  field,
  readOnly,
  wrap,
}: RecordUrlValueProps) => {
  const record = useRecord();
  const { value, setValue, clearValue } = useRecordField<StringFieldValue>({
    field,
  });
  const url = value?.value ?? '';
  const canOpen = url && isValidUrl(url);
  const isReadOnly = !record.canEdit || !!readOnly;

  if (isReadOnly && !url) return null;

  return (
    <HoverCard openDelay={300}>
      <HoverCardTrigger asChild>
        <div className="h-full w-full">
          <RecordValueInput
            value={url}
            readOnly={isReadOnly}
            wrap={wrap}
            onChange={(newValue) => {
              if (newValue === '') {
                clearValue();
              } else {
                setValue({ type: 'string', value: newValue });
              }
            }}
          />
        </div>
      </HoverCardTrigger>
      <HoverCardContent
        className={cn(
          'flex w-full min-w-80 max-w-lg flex-row items-center justify-between gap-2 overflow-hidden',
          !canOpen && 'hidden'
        )}
      >
        <a
          className="text-blue-500 underline cursor-pointer hover:text-blue-600 text-ellipsis w-full overflow-hidden whitespace-nowrap"
          onClick={() => {
            if (!canOpen) return;

            window.colanode.openExternalUrl(url);
          }}
        >
          {url}
        </a>
        <ExternalLink className="size-4 min-h-4 min-w-4 text-muted-foreground" />
      </HoverCardContent>
    </HoverCard>
  );
};
