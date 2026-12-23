import { Plus } from 'lucide-react';

import {
  SpecialId,
  type DatabaseViewGroupFilterAttributes,
} from '@colanode/core';
import { ViewBooleanFieldFilter } from '@colanode/ui/components/databases/search/view-boolean-field-filter';
import { ViewCollaboratorFieldFilter } from '@colanode/ui/components/databases/search/view-collaborator-field-filter';
import { ViewCreatedAtFieldFilter } from '@colanode/ui/components/databases/search/view-created-at-field-fitler';
import { ViewCreatedByFieldFilter } from '@colanode/ui/components/databases/search/view-created-by-field-filter';
import { ViewDateFieldFilter } from '@colanode/ui/components/databases/search/view-date-field-filter';
import { ViewEmailFieldFilter } from '@colanode/ui/components/databases/search/view-email-field-filter';
import { ViewFilterAddPopover } from '@colanode/ui/components/databases/search/view-filter-add-popover';
import { ViewMultiSelectFieldFilter } from '@colanode/ui/components/databases/search/view-multi-select-field-filter';
import { ViewNameFieldFilter } from '@colanode/ui/components/databases/search/view-name-field-filter';
import { ViewNumberFieldFilter } from '@colanode/ui/components/databases/search/view-number-field-filter';
import { ViewPhoneFieldFilter } from '@colanode/ui/components/databases/search/view-phone-field-filter';
import { ViewRelationFieldFilter } from '@colanode/ui/components/databases/search/view-relation-field-filter';
import { ViewSelectFieldFilter } from '@colanode/ui/components/databases/search/view-select-field-filter';
import { ViewTextFieldFilter } from '@colanode/ui/components/databases/search/view-text-field-filter';
import { ViewUpdatedAtFieldFilter } from '@colanode/ui/components/databases/search/view-updated-at-field-filter';
import { ViewUpdatedByFieldFilter } from '@colanode/ui/components/databases/search/view-updated-by-field-filter';
import { ViewUrlFieldFilter } from '@colanode/ui/components/databases/search/view-url-field-filter';
import { Button } from '@colanode/ui/components/ui/button';
import { useDatabase } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { useViewFilter } from '@colanode/ui/hooks/use-view-filter';

export const ViewFilters = () => {
  const database = useDatabase();
  const view = useDatabaseView();

  return (
    <div className="flex flex-row items-center gap-2">
      {view.filters &&
        view.filters.map((filter) => {
          if (filter.type === 'group') {
            return <ViewGroupFilter key={filter.id} filter={filter} />;
          }

          if (filter.fieldId === SpecialId.Name) {
            return <ViewNameFieldFilter key={filter.id} filter={filter} />;
          }

          const field = database.fields.find(
            (field) => field.id === filter.fieldId
          );

          if (!field) {
            return null;
          }

          switch (field.type) {
            case 'boolean':
              return (
                <ViewBooleanFieldFilter
                  key={filter.id}
                  field={field}
                  filter={filter}
                />
              );
            case 'collaborator':
              return (
                <ViewCollaboratorFieldFilter
                  key={filter.id}
                  field={field}
                  filter={filter}
                />
              );
            case 'created_at':
              return (
                <ViewCreatedAtFieldFilter
                  key={filter.id}
                  field={field}
                  filter={filter}
                />
              );
            case 'created_by':
              return (
                <ViewCreatedByFieldFilter
                  key={filter.id}
                  field={field}
                  filter={filter}
                />
              );
            case 'date':
              return (
                <ViewDateFieldFilter
                  key={filter.id}
                  field={field}
                  filter={filter}
                />
              );
            case 'email':
              return (
                <ViewEmailFieldFilter
                  key={filter.id}
                  field={field}
                  filter={filter}
                />
              );
            case 'file':
              return null;
            case 'multi_select':
              return (
                <ViewMultiSelectFieldFilter
                  key={filter.id}
                  field={field}
                  filter={filter}
                />
              );
            case 'number':
              return (
                <ViewNumberFieldFilter
                  key={filter.id}
                  field={field}
                  filter={filter}
                />
              );
            case 'phone':
              return (
                <ViewPhoneFieldFilter
                  key={filter.id}
                  field={field}
                  filter={filter}
                />
              );
            case 'select':
              return (
                <ViewSelectFieldFilter
                  key={filter.id}
                  field={field}
                  filter={filter}
                />
              );
            case 'text':
              return (
                <ViewTextFieldFilter
                  key={filter.id}
                  field={field}
                  filter={filter}
                />
              );

            case 'url':
              return (
                <ViewUrlFieldFilter
                  key={filter.id}
                  field={field}
                  filter={filter}
                />
              );
            case 'updated_at':
              return (
                <ViewUpdatedAtFieldFilter
                  key={filter.id}
                  field={field}
                  filter={filter}
                />
              );
            case 'updated_by':
              return (
                <ViewUpdatedByFieldFilter
                  key={filter.id}
                  field={field}
                  filter={filter}
                />
              );
            case 'relation':
              return (
                <ViewRelationFieldFilter
                  key={filter.id}
                  field={field}
                  filter={filter}
                />
              );

            default:
              return null;
          }
        })}
      <ViewFilterAddPopover>
        <button className="flex cursor-pointer flex-row items-center gap-1 rounded-lg p-1 text-sm text-muted-foreground hover:bg-accent">
          <Plus className="size-4" />
          Add filter
        </button>
      </ViewFilterAddPopover>
    </div>
  );
};

const ViewGroupFilter = ({
  filter,
}: {
  filter: DatabaseViewGroupFilterAttributes;
}) => {
  const database = useDatabase();
  const view = useDatabaseView();
  const { removeFilter } = useViewFilter({
    viewId: view.id,
    filterId: filter.id,
  });
  const operator = filter.operator.toUpperCase();
  return (
    <details className="rounded border border-dashed p-2 text-sm">
      <summary className="cursor-pointer">
        {operator} filter group ({filter.filters.length} conditions)
      </summary>
      <p className="text-muted-foreground">
        {filter.operator === 'or'
          ? 'Match any condition'
          : 'Match all conditions'}
      </p>
      <ul className="space-y-1 py-2">
        {filter.filters.map((child) => {
          const field = database.fields.find((f) => f.id === child.fieldId);
          const name =
            child.fieldId === SpecialId.Name
              ? (database.nameField?.name ?? 'Name')
              : (field?.name ?? `Unavailable field (${child.fieldId})`);
          const label = (value: string) =>
            field?.type === 'select' || field?.type === 'multi_select'
              ? (field.options?.[value]?.name ?? value)
              : value;
          const value = Array.isArray(child.value)
            ? child.value.map(label).join(', ')
            : child.value == null
              ? ''
              : typeof child.value === 'string'
                ? label(child.value)
                : String(child.value);
          return (
            <li key={child.id}>
              {name}: {child.operator.replaceAll('_', ' ')}
              {value && ` · ${value}`}
            </li>
          );
        })}
      </ul>
      {database.canEdit && !database.isLocked && !database.shared && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={removeFilter}
        >
          Remove {operator} filter group
        </Button>
      )}
    </details>
  );
};
