import { FieldAttributes, readFieldCell } from '@colanode/core';
import { RecordOriginalValue } from '@colanode/ui/components/records/record-original-value';
import { RecordBooleanValue } from '@colanode/ui/components/records/values/record-boolean-value';
import { RecordCollaboratorValue } from '@colanode/ui/components/records/values/record-collaborator-value';
import { RecordCreatedAtValue } from '@colanode/ui/components/records/values/record-created-at-value';
import { RecordCreatedByValue } from '@colanode/ui/components/records/values/record-created-by-value';
import { RecordDateValue } from '@colanode/ui/components/records/values/record-date-value';
import { RecordEmailValue } from '@colanode/ui/components/records/values/record-email-value';
import { RecordMultiSelectValue } from '@colanode/ui/components/records/values/record-multi-select-value';
import { RecordNumberValue } from '@colanode/ui/components/records/values/record-number-value';
import { RecordPhoneValue } from '@colanode/ui/components/records/values/record-phone-value';
import { RecordRelationValue } from '@colanode/ui/components/records/values/record-relation-value';
import { RecordRollupValue } from '@colanode/ui/components/records/values/record-rollup-value';
import { RecordSelectValue } from '@colanode/ui/components/records/values/record-select-value';
import { RecordTextValue } from '@colanode/ui/components/records/values/record-text-value';
import { RecordUpdatedAtValue } from '@colanode/ui/components/records/values/record-updated-at-value';
import { RecordUpdatedByValue } from '@colanode/ui/components/records/values/record-updated-by-value';
import { RecordUrlValue } from '@colanode/ui/components/records/values/record-url-value';
import { useRecord } from '@colanode/ui/contexts/record';
import { useDatabase } from '@colanode/ui/contexts/database';
import { SharedRecordReferenceValue } from './values/shared-record-reference-value';

interface RecordFieldValueProps {
  field: FieldAttributes;
  readOnly?: boolean;
  /** Show a text field in full, on as many lines as it takes. */
  multiline?: boolean;
  /** Show any value in full that way: the cell of a table that wraps. */
  wrap?: boolean;
}

export const RecordFieldValue = (props: RecordFieldValueProps) => {
  const record = useRecord();
  const database = useDatabase();
  if (
    database.partialShare &&
    (props.field.type === 'collaborator' || props.field.type === 'relation')
  ) {
    return (
      <SharedRecordReferenceValue
        field={props.field}
        readOnly={props.readOnly}
      />
    );
  }
  const { original } = readFieldCell(record.fields, props.field);
  if (original === null) return <RecordTypedValue {...props} />;
  return (
    <RecordOriginalValue
      field={props.field}
      original={original}
      readOnly={props.readOnly}
      wrap={props.wrap || props.multiline}
    >
      <RecordTypedValue {...props} />
    </RecordOriginalValue>
  );
};

const RecordTypedValue = ({
  field,
  readOnly,
  multiline,
  wrap,
}: RecordFieldValueProps) => {
  switch (field.type) {
    case 'boolean':
      return <RecordBooleanValue field={field} readOnly={readOnly} />;
    case 'created_at':
      return <RecordCreatedAtValue field={field} />;
    case 'created_by':
      return <RecordCreatedByValue field={field} />;
    case 'collaborator':
      return <RecordCollaboratorValue field={field} readOnly={readOnly} />;
    case 'date':
      return <RecordDateValue field={field} readOnly={readOnly} />;
    case 'email':
      return <RecordEmailValue field={field} readOnly={readOnly} wrap={wrap} />;
    case 'multi_select':
      return (
        <RecordMultiSelectValue field={field} readOnly={readOnly} wrap={wrap} />
      );
    case 'number':
      return (
        <RecordNumberValue field={field} readOnly={readOnly} wrap={wrap} />
      );
    case 'phone':
      return <RecordPhoneValue field={field} readOnly={readOnly} wrap={wrap} />;
    case 'select':
      return (
        <RecordSelectValue field={field} readOnly={readOnly} wrap={wrap} />
      );
    case 'relation':
      return (
        <RecordRelationValue field={field} readOnly={readOnly} wrap={wrap} />
      );
    case 'rollup':
      return <RecordRollupValue field={field} wrap={multiline || wrap} />;
    case 'text':
      return (
        <RecordTextValue
          field={field}
          readOnly={readOnly}
          multiline={multiline || wrap}
        />
      );
    case 'url':
      return <RecordUrlValue field={field} readOnly={readOnly} wrap={wrap} />;
    case 'updated_at':
      return <RecordUpdatedAtValue field={field} />;
    case 'updated_by':
      return <RecordUpdatedByValue field={field} />;
    default:
      return null;
  }
};
