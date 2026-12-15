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
};
export function stableId(suffix: string, ...parts: unknown[]): string;
export function convertExistingView(
  databaseId: string,
  view: unknown,
  properties: unknown,
  destinationFields: Record<string, FieldAttributes>,
  bindings?: Record<string, string>
): {
  settings: Omit<
    DatabaseViewAttributes,
    'type' | 'parentId' | 'name' | 'index'
  > | null;
  details: { code: string; setting?: string; view?: string }[];
};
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
