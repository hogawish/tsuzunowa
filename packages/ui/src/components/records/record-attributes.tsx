import { Fragment } from 'react';

import { sharedRecordFieldValueTypes } from '@colanode/core';
import { FieldAddButton } from '@colanode/ui/components/databases/fields/field-add-button';
import { KeptValueMark } from '@colanode/ui/components/records/kept-value-mark';
import { RecordAvatar } from '@colanode/ui/components/records/record-avatar';
import { RecordField } from '@colanode/ui/components/records/record-field';
import { RecordFieldValue } from '@colanode/ui/components/records/record-field-value';
import { RecordName } from '@colanode/ui/components/records/record-name';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useRecord } from '@colanode/ui/contexts/record';
import { useKeptValues } from '@colanode/ui/hooks/use-kept-values';
import { findKeptCell, findKeptTitle } from '@colanode/ui/lib/kept-values';
import { isRecordFieldEmpty } from '@colanode/ui/lib/records';

export const RecordAttributes = ({ badge }: { badge?: React.ReactNode }) => {
  const database = useDatabase();
  const record = useRecord();
  const keptValues = useKeptValues(record.id, !database.shared);
  const keptTitle = findKeptTitle(keptValues, record);

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-row gap-2">
        <RecordAvatar />
        <RecordName hugsText={!!keptTitle || !!badge} />
        {badge}
        {keptTitle && (
          <KeptValueMark
            choice={keptTitle}
            canEdit={record.canEdit}
            className="self-center"
          />
        )}
      </div>
      <div className="flex flex-col gap-2">
        {[...database.fields]
          .sort((a, b) => a.index.localeCompare(b.index))
          .map((field) => {
            const kept = findKeptCell(keptValues, record, field);
            return (
              <Fragment key={field.id}>
                <div className="flex min-h-8 flex-row gap-2">
                  <div className="w-60 max-w-60 shrink-0">
                    <RecordField field={field} />
                  </div>
                  <div className="group/value relative min-w-0 flex-1 max-w-lg p-1">
                    {kept && (
                      <KeptValueMark
                        choice={kept}
                        field={field}
                        canEdit={record.canEdit}
                        className="absolute top-1.5 -left-5"
                      />
                    )}
                    {isRecordFieldEmpty(record, field) && (
                      // Out of the way while someone types: a number is saved
                      // only when they leave the box.
                      <span
                        data-export-exclude
                        className="pointer-events-none absolute top-1 left-1 text-sm leading-6 text-muted-foreground group-focus-within/value:hidden"
                      >
                        Empty
                      </span>
                    )}
                    <RecordFieldValue
                      field={field}
                      multiline
                      readOnly={
                        !!record.saveSharedRecord &&
                        !Object.hasOwn(
                          sharedRecordFieldValueTypes,
                          field.type
                        ) &&
                        field.type !== 'collaborator' &&
                        field.type !== 'relation'
                      }
                    />
                  </div>
                </div>
              </Fragment>
            );
          })}
        <FieldAddButton />
      </div>
    </div>
  );
};
