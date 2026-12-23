import { eq, useLiveQuery } from '@tanstack/react-db';
import { ChevronDown, ChevronRight, CircleDashed } from 'lucide-react';
import { type ReactNode, useMemo, useState } from 'react';

import type {
  DatabaseViewFilterAttributes,
  FieldAttributes,
} from '@colanode/core';
import { Avatar } from '@colanode/ui/components/avatars/avatar';
import { DatabaseExportStatus } from '@colanode/ui/components/databases/database-export-status';
import { SelectOptionBadge } from '@colanode/ui/components/databases/fields/select-option-badge';
import { TimelineSection } from '@colanode/ui/components/databases/timelines/timeline-section';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useRecordCounts } from '@colanode/ui/hooks/use-record-counts';
import {
  getOrderedSelectOptions,
  getSelectOptionColorClass,
} from '@colanode/ui/lib/databases';

interface TimelineGroupsProps {
  field: FieldAttributes;
  filters: DatabaseViewFilterAttributes[];
}

export const TimelineGroups = ({ field, filters }: TimelineGroupsProps) => {
  const query = useRecordCounts(field, filters);
  const counts = new Map(
    (query.data?.values ?? []).map(({ value, count }) => [value, count])
  );
  const options =
    field.type === 'select' || field.type === 'multi_select'
      ? getOrderedSelectOptions(field)
      : [];
  const known = new Set(options.map(({ id }) => id));
  const noValueCount = query.data?.noValueCount ?? 0;

  // Only groups that have something to draw. A value whose option was since
  // deleted still has its records, so it keeps a group of its own.
  return (
    <>
      <DatabaseExportStatus query={query} />
      {query.isError && (
        <p role="alert" className="sticky left-0 w-fit p-3 text-sm">
          Could not load groups.
        </p>
      )}
      {options.map(
        (option) =>
          counts.has(option.id) && (
            <TimelineGroup
              key={option.id}
              field={field}
              filters={filters}
              value={option.id}
              count={counts.get(option.id)!}
              barClass={getSelectOptionColorClass(option.color)}
              label={
                <SelectOptionBadge name={option.name} color={option.color} />
              }
            />
          )
      )}
      {[...counts]
        .filter(([value]) => !known.has(value))
        .map(([value, count]) => (
          <TimelineGroup
            key={value}
            field={field}
            filters={filters}
            value={value}
            count={count}
            label={
              field.type === 'select' || field.type === 'multi_select' ? (
                'Unknown'
              ) : (
                <UserLabel userId={value} />
              )
            }
          />
        ))}
      {noValueCount > 0 && (
        <TimelineGroup
          key="no-value"
          field={field}
          filters={filters}
          value={null}
          count={noValueCount}
          label={
            <span className="flex items-center gap-1 text-muted-foreground">
              <CircleDashed className="size-4" /> No {field.name}
            </span>
          }
        />
      )}
    </>
  );
};

const UserLabel = ({ userId }: { userId: string }) => {
  const workspace = useWorkspace();
  const { data: user } = useLiveQuery(
    (q) =>
      q
        .from({ users: workspace.collections.users })
        .where(({ users }) => eq(users.id, userId))
        .findOne(),
    [workspace.userId, userId]
  );
  if (!user) return 'Unknown';
  return (
    <span className="flex min-w-0 items-center gap-1">
      <Avatar
        id={user.id}
        name={user.name}
        avatar={user.avatar}
        className="size-5"
      />
      <span className="truncate">{user.name}</span>
    </span>
  );
};

const TimelineGroup = ({
  field,
  filters,
  value,
  count,
  label,
  barClass,
}: TimelineGroupsProps & {
  value: string | null;
  count: number;
  label: ReactNode;
  barClass?: string;
}) => {
  const [open, setOpen] = useState(true);
  const groupFilters = useMemo(
    (): DatabaseViewFilterAttributes[] => [
      ...filters,
      {
        id: 'timeline_group',
        type: 'field',
        fieldId: field.id,
        ...(value === null
          ? { operator: 'is_empty' }
          : { operator: 'is_in', value: [value] }),
      },
    ],
    [filters, field.id, value]
  );
  const Chevron = open ? ChevronDown : ChevronRight;

  return (
    <section>
      <div className="flex h-8 border-b bg-muted/40">
        <button
          type="button"
          aria-expanded={open}
          className="sticky left-0 flex w-fit max-w-80 cursor-pointer items-center gap-1 px-1 text-sm"
          onClick={() => setOpen(!open)}
        >
          <Chevron className="size-4 shrink-0" />
          {label}
          <span className="ml-1 text-muted-foreground">
            {count.toLocaleString()}
          </span>
        </button>
      </div>
      {open && (
        <TimelineSection
          filters={groupFilters}
          count={count}
          barClass={barClass}
        />
      )}
    </section>
  );
};
