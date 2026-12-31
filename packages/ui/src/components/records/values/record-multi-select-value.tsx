import { useState } from 'react';

import { MultiSelectFieldAttributes } from '@colanode/core';
import { SelectFieldOptions } from '@colanode/ui/components/databases/fields/select-field-options';
import { SelectOptionBadge } from '@colanode/ui/components/databases/fields/select-option-badge';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@colanode/ui/components/ui/popover';
import { useRecord } from '@colanode/ui/contexts/record';
import { useRecordList } from '@colanode/ui/hooks/use-record-list';
import { getOrderedSelectOptions } from '@colanode/ui/lib/databases';

interface RecordMultiSelectValueProps {
  field: MultiSelectFieldAttributes;
  readOnly?: boolean;
  wrap?: boolean;
}

export const RecordMultiSelectValue = ({
  field,
  readOnly,
  wrap,
}: RecordMultiSelectValueProps) => {
  const record = useRecord();

  const [open, setOpen] = useState(false);
  const { ids: selectedOptionIds, setListed } = useRecordList(field);
  const selectedOptions = getOrderedSelectOptions(field).filter((option) =>
    selectedOptionIds.includes(option.id)
  );

  if (!record.canEdit || readOnly) {
    return (
      <div className="flex h-full w-full cursor-pointer flex-wrap gap-1 p-0">
        {selectedOptions?.map((option) => (
          <SelectOptionBadge
            key={option.id}
            name={option.name}
            color={option.color}
            wrap={wrap}
          />
        ))}
        {selectedOptions?.length === 0 && ' '}
      </div>
    );
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <div className="flex h-full w-full cursor-pointer flex-wrap gap-1 p-0">
          {selectedOptions?.map((option) => (
            <SelectOptionBadge
              key={option.id}
              name={option.name}
              color={option.color}
              wrap={wrap}
            />
          ))}
          {selectedOptions?.length === 0 && ' '}
        </div>
      </PopoverTrigger>
      <PopoverContent className="w-80 p-1">
        <SelectFieldOptions
          field={field}
          values={selectedOptionIds}
          onSelect={(id) => {
            if (!record.canEdit || readOnly) return;

            setListed(id, !selectedOptionIds.includes(id));
          }}
          allowAdd={true}
        />
      </PopoverContent>
    </Popover>
  );
};
