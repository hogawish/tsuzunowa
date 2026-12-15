import {
  createHash,
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import type { FieldAttributes, FieldValue } from '@colanode/core';

export const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function notionSnapshotDigest(response: Record<string, unknown>) {
  // Notion gives each HTTP response a different request ID, even when the
  // resource is unchanged. Keep every resource field in the comparison.
  const content = Object.fromEntries(
    Object.entries(response).filter(([key]) => key !== 'request_id')
  );
  const serialized = JSON.stringify(content, (_, value: unknown) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value))
      return value;
    const object = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(object)
        .sort()
        .map((key) => [key, object[key]])
    );
  });
  return createHash('sha256').update(serialized).digest('hex');
}

export function encryptNotionToken(
  token: string,
  key: string,
  workspaceId: string
) {
  const bytes = Buffer.from(key, 'base64');
  if (bytes.length !== 32)
    throw new Error(
      'Notion migration encryption key must contain 32 base64-encoded bytes.'
    );
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', bytes, iv);
  cipher.setAAD(Buffer.from(workspaceId));
  const data = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), data]
    .map((part) => part.toString('base64'))
    .join('.');
}

export function decryptNotionToken(
  secret: string,
  key: string,
  workspaceId: string
) {
  const [iv, tag, data] = secret
    .split('.')
    .map((part) => Buffer.from(part, 'base64'));
  const decipher = createDecipheriv(
    'aes-256-gcm',
    Buffer.from(key, 'base64'),
    iv!
  );
  decipher.setAAD(Buffer.from(workspaceId));
  decipher.setAuthTag(tag!);
  return Buffer.concat([decipher.update(data!), decipher.final()]).toString(
    'utf8'
  );
}

export type SourceProperty = {
  id: string;
  name: string;
  type: string;
  select?: { options: { id: string; name: string; color: string }[] };
  status?: { options: { id: string; name: string; color: string }[] };
};
export type SourceValue = {
  id: string;
  type: string;
  title?: { plain_text?: string; text?: { content: string } }[];
  rich_text?: { plain_text?: string; text?: { content: string } }[];
  select?: { id: string; name: string } | null;
  status?: { id: string; name: string } | null;
  number?: number | null;
  checkbox?: boolean;
  date?: { start: string } | null;
  url?: string | null;
  email?: string | null;
  phone_number?: string | null;
  people?: { id: string; type?: string; person?: { email?: string } }[];
  has_more?: boolean;
};
export type SourceRow = {
  id: string;
  object: string;
  last_edited_time: string;
  in_trash?: boolean;
  archived?: boolean;
  parent?: { data_source_id?: string };
  properties: Record<string, SourceValue>;
};
export const plainId = (id: string) => id.replaceAll('-', '').toLowerCase();
export const propertyById = (
  properties: Record<string, SourceValue>,
  id: string
) => Object.values(properties).find((property) => property.id === id);

export function comparableValue(value: SourceValue | undefined): string | null {
  if (!value) return null;
  const text = (parts: SourceValue['title']) =>
    parts
      ?.map((part) => part.plain_text ?? part.text?.content ?? '')
      .join('') ?? '';
  switch (value.type) {
    case 'title':
      return text(value.title);
    case 'rich_text':
      return text(value.rich_text);
    case 'select':
      return value.select?.name ?? '';
    case 'status':
      return value.status?.name ?? '';
    case 'number':
      return value.number == null ? '' : String(value.number);
    case 'checkbox':
      return typeof value.checkbox === 'boolean'
        ? String(value.checkbox)
        : null;
    case 'date':
      return value.date?.start ?? '';
    case 'url':
      return value.url ?? '';
    case 'email':
      return value.email ?? '';
    case 'phone_number':
      return value.phone_number ?? '';
    default:
      return null;
  }
}

export function matchKey(values: (string | null)[]) {
  if (
    values.some((value) => value === null) ||
    values.every((value) => value === '')
  )
    return null;
  return JSON.stringify(values.map((value) => value!.replaceAll('\r\n', '\n')));
}

export function destinationMatchKey(
  name: string,
  fields: Record<string, FieldValue>,
  definitions: Record<string, FieldAttributes>,
  keys: string[]
) {
  return matchKey(
    keys.map((key) => {
      if (key === 'name') return name;
      const field = definitions[key];
      const value = fields[key];
      if (!field) return null;
      if (!value) return '';
      if (field.type === 'select' && value.type === 'string')
        return field.options?.[value.value]?.name ?? null;
      return typeof value.value === 'string' ||
        typeof value.value === 'number' ||
        typeof value.value === 'boolean'
        ? String(value.value)
        : null;
    })
  );
}

export const sameValue = (a: unknown, b: unknown) => isDeepStrictEqual(a, b);
export const emptyValue = (value: FieldValue | undefined) =>
  !value ||
  (value.type === 'string_array'
    ? value.value.length === 0
    : value.value === '');
