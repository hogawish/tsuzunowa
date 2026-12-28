import { type ReactNode, useState } from 'react';

import { STANDARD_STORAGE_LIMITS } from '@colanode/client/lib';
import type {
  BrowserStoragePolicy,
  ServerBrowserStorage,
} from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import { Checkbox } from '@colanode/ui/components/ui/checkbox';
import { Input } from '@colanode/ui/components/ui/input';
import { useServer } from '@colanode/ui/contexts/server';
import { useMutation } from '@colanode/ui/hooks/use-mutation';
import {
  FILE_SIZES,
  formatStorage,
  listSizes,
  TEXT_SIZES,
} from '@colanode/ui/lib/storage-sizes';

const standard = STANDARD_STORAGE_LIMITS;

const SizeSelect = ({
  label,
  none,
  sizes,
  value,
  disabled,
  onChange,
}: {
  label: string;
  /** What it means that no size is set. */
  none: string;
  sizes: number[];
  value: number | null;
  disabled: boolean;
  onChange: (value: number | null) => void;
}) => (
  <label className="block space-y-1.5 text-sm">
    <span>{label}</span>
    <select
      className="block w-full rounded-md border bg-background p-2 text-sm"
      disabled={disabled}
      value={value ?? ''}
      onChange={(event) =>
        onChange(event.target.value ? Number(event.target.value) : null)
      }
    >
      <option value="">{none}</option>
      {listSizes(sizes, null, value).map((size) => (
        <option key={size} value={size}>
          {formatStorage(size)}
        </option>
      ))}
    </select>
  </label>
);

const Group = ({ title, children }: { title: string; children: ReactNode }) => (
  <fieldset className="space-y-3">
    <legend className="text-sm font-semibold">{title}</legend>
    {children}
  </fieldset>
);

const isOverMaximum = (amount: {
  default: number | null;
  max: number | null;
}) =>
  amount.default !== null && amount.max !== null && amount.default > amount.max;

export const ServerBrowserStorageSettings = ({
  accountId,
}: {
  accountId: string;
}) => {
  const attributes = useServer().attributes;
  const current = attributes?.browserStorage;
  const { mutate, isPending } = useMutation();
  const [draft, setDraft] = useState<ServerBrowserStorage>();
  const [saved, setSaved] = useState<ServerBrowserStorage>();
  const [error, setError] = useState<string>();
  if (!current) return null;

  const settings = saved && saved.version > current.version ? saved : current;
  const isStale = !!draft && draft.version !== settings.version;
  const { text, files } = draft && !isStale ? draft : settings;
  const change = (next: Partial<BrowserStoragePolicy>) => {
    setDraft({ text, files, version: settings.version, ...next });
    setError(undefined);
  };
  const days = files.days;
  const problem =
    isOverMaximum(text) || isOverMaximum(files)
      ? 'A default cannot be larger than its maximum.'
      : days !== null && !(Number.isInteger(days) && days >= 1 && days <= 3650)
        ? 'Choose between 1 and 3650 days.'
        : undefined;

  return (
    <section className="space-y-4 border-b pb-6">
      <h3 className="text-xl font-semibold">Data kept in browsers</h3>
      <div className="space-y-2 text-sm text-muted-foreground">
        <p>
          Each browser keeps the pages and attachments a person opened, so that
          they open quickly and offline. The amounts are for each workspace in
          each browser. People choose their own amount up to the maximum, under
          Browser storage in their settings.
        </p>
        <p>
          This is about disk space and speed. It does not stop anyone from
          saving or copying what they can open.
        </p>
      </div>
      <Group title="Page text">
        {attributes.scopedDocumentSync === true ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <SizeSelect
              label="Default"
              none={`Standard (${formatStorage(standard.text.bytes)}, up to ${standard.text.pages} pages)`}
              sizes={TEXT_SIZES}
              value={text.default}
              disabled={isPending}
              onChange={(value) =>
                change({ text: { ...text, default: value } })
              }
            />
            <SizeSelect
              label="Maximum a person can choose"
              none="No maximum"
              sizes={TEXT_SIZES}
              value={text.max}
              disabled={isPending}
              onChange={(value) => change({ text: { ...text, max: value } })}
            />
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            Scoped document sync is off on this server, so browsers store the
            text of every page and no amount applies.
          </p>
        )}
      </Group>
      <Group title="Attachments">
        <label className="flex items-start gap-2 text-sm">
          <Checkbox
            className="mt-0.5"
            checked={files.keep}
            disabled={isPending}
            onCheckedChange={(checked) =>
              change({ files: { ...files, keep: checked === true } })
            }
          />
          <span>
            Keep attachments in browsers
            <span className="block text-muted-foreground">
              When this is off, attachments still open, download and upload, and
              are fetched again each time. An upload stays in the browser until
              it has finished.
            </span>
          </span>
        </label>
        {files.keep && (
          <div className="grid gap-3 sm:grid-cols-2">
            <SizeSelect
              label="Default"
              none="No limit on the total"
              sizes={FILE_SIZES}
              value={files.default}
              disabled={isPending}
              onChange={(value) =>
                change({ files: { ...files, default: value } })
              }
            />
            <SizeSelect
              label="Maximum a person can choose"
              none="No maximum"
              sizes={FILE_SIZES}
              value={files.max}
              disabled={isPending}
              onChange={(value) => change({ files: { ...files, max: value } })}
            />
            <label className="block space-y-1.5 text-sm">
              <span>Days to keep an attachment that is not opened</span>
              <Input
                type="number"
                min={1}
                max={3650}
                disabled={isPending}
                placeholder={`${standard.files.days} (standard)`}
                value={days ?? ''}
                onChange={(event) =>
                  change({
                    files: {
                      ...files,
                      days: event.target.value
                        ? Number(event.target.value)
                        : null,
                    },
                  })
                }
              />
            </label>
          </div>
        )}
      </Group>
      <Button
        disabled={isPending || !draft || isStale || !!problem}
        onClick={() => {
          if (!draft || isStale) return;
          void mutate({
            input: {
              type: 'server.browser-storage.change',
              accountId,
              policy: { text, files },
              expectedVersion: draft.version,
            },
            onSuccess: (result) => {
              setSaved(result);
              setDraft(undefined);
              setError(undefined);
            },
            onError: ({ message }) => setError(message),
          });
        }}
      >
        Save
      </Button>
      {isStale ? (
        <p role="alert" className="text-sm">
          These settings changed. Review them and save again.
        </p>
      ) : problem || error ? (
        <p role="alert" className="text-sm text-destructive">
          {problem ?? error}
        </p>
      ) : (
        saved &&
        !draft &&
        saved.version === settings.version && (
          <p role="status" className="text-sm">
            Saved. Browsers follow within a few minutes of being online.
          </p>
        )
      )}
    </section>
  );
};
