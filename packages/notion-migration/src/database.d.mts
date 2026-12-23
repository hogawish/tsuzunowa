import type {
  DatabaseAttributes,
  DatabaseViewAttributes,
  FieldAttributes,
  FieldValue,
} from '@colanode/core';
export type ViewSettings = Omit<
  DatabaseViewAttributes,
  'type' | 'parentId' | 'name' | 'index'
>;
export type ConversionDifference = {
  code: string;
  setting?: string;
  view?: string;
  // The setting could not be carried over, but the view that came out still
  // shows every record the Notion view showed. A difference without this flag
  // is one nobody has reasoned about, and the view waits to be accepted.
  approximate?: boolean;
};
export function stableId(suffix: string, ...parts: unknown[]): string;
export function convertExistingView(
  databaseId: string,
  view: unknown,
  properties: unknown,
  destinationFields: Record<string, FieldAttributes>,
  // An own binding with an empty ID explicitly leaves a conflicted source unbound.
  bindings?: Record<string, string>,
  rangeBindings?: Record<string, string>
): {
  settings: Omit<
    DatabaseViewAttributes,
    'type' | 'parentId' | 'name' | 'index'
  > | null;
  details: ConversionDifference[];
};
export function convertTypedField(
  property: unknown,
  existing: FieldAttributes
): FieldAttributes | null;
// The IDs of the date properties that hold a range in any of these records.
export function dateRangeProperties(
  records: { properties?: unknown }[]
): string[];
export function convertDatabase(
  id: string,
  database: unknown
): {
  settings: Pick<DatabaseAttributes, 'fields' | 'nameField'>;
  views: {
    sourceId: string;
    name: string;
    settings: ViewSettings & { index: string };
  }[];
  details: ConversionDifference[];
  record(properties: unknown): {
    fields: Record<string, FieldValue>;
    details: ConversionDifference[];
  };
};
