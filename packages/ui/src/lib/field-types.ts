import type { FieldKind } from '@colanode/core';

interface FieldTypeOption {
  name: string;
  type: FieldKind;
}

export const fieldTypes: FieldTypeOption[] = [
  {
    name: 'Boolean',
    type: 'boolean',
  },
  {
    name: 'Collaborator',
    type: 'collaborator',
  },
  {
    name: 'Created Date & Time',
    type: 'created_at',
  },
  {
    name: 'Created by user',
    type: 'created_by',
  },
  {
    name: 'Date',
    type: 'date',
  },
  {
    name: 'Email',
    type: 'email',
  },
  {
    name: 'Formula',
    type: 'formula',
  },
  {
    name: 'Multi Select',
    type: 'multi_select',
  },
  {
    name: 'Number',
    type: 'number',
  },
  {
    name: 'Phone',
    type: 'phone',
  },
  {
    name: 'Select',
    type: 'select',
  },
  {
    name: 'Relation',
    type: 'relation',
  },
  {
    name: 'Rollup',
    type: 'rollup',
  },
  {
    name: 'Text',
    type: 'text',
  },
  {
    name: 'Url',
    type: 'url',
  },
  {
    name: 'Last Updated Date & Time',
    type: 'updated_at',
  },
  {
    name: 'Last Updated By',
    type: 'updated_by',
  },
];

export const fieldTypeName = (type: FieldKind) =>
  fieldTypes.find((option) => option.type === type)?.name ?? type;
