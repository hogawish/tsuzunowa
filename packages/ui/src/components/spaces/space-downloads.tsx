import { useState } from 'react';

import type { SpaceDownloads as Level } from '@colanode/core';
import { Separator } from '@colanode/ui/components/ui/separator';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useMutation } from '@colanode/ui/hooks/use-mutation';
import { useQuery } from '@colanode/ui/hooks/use-query';

const levels: { value: Level; label: string }[] = [
  { value: 'everyone', label: 'Everyone who can see them' },
  { value: 'editors', label: 'Editors and space admins' },
  { value: 'admins', label: 'Space admins only' },
];

const describeCount = ({
  total,
  throughPages,
}: {
  total: number;
  throughPages: number;
}) =>
  [
    total === 1 ? '1 person' : `${total} people`,
    throughPages > 0 && ` (${throughPages} through page sharing)`,
  ]
    .filter(Boolean)
    .join('');

/** Who may download the attachments of a space, for its administrators. */
export const SpaceDownloads = ({ spaceId }: { spaceId: string }) => {
  const { userId } = useWorkspace();
  const query = useQuery(
    { type: 'space.downloads', userId, spaceId },
    { retry: false, gcTime: 0 }
  );
  const { mutate, isPending } = useMutation();
  const [message, setMessage] = useState<{ success: boolean; text: string }>();
  const settings = query.data;

  if (!settings && !query.isError) return null;

  const save = (downloads: Level) => {
    setMessage(undefined);
    mutate({
      input: { type: 'space.downloads.set', userId, spaceId, downloads },
      onSuccess() {
        void query.refetch();
        setMessage({ success: true, text: 'Download setting saved.' });
      },
      onError(error) {
        void query.refetch();
        setMessage({ success: false, text: error.message });
      },
    });
  };

  return (
    <section className="space-y-6" aria-labelledby="space-downloads-title">
      <div>
        <h2
          id="space-downloads-title"
          className="text-2xl font-semibold tracking-tight"
        >
          Downloads
        </h2>
        <Separator className="mt-3" />
      </div>
      {!settings ? (
        <p role="alert" className="text-sm text-destructive">
          Could not load who can download attachments.
        </p>
      ) : (
        <>
          <fieldset
            className="space-y-2"
            disabled={isPending || query.isFetching}
          >
            <legend className="mb-2 text-sm">
              Who can download attachments
            </legend>
            {levels.map(({ value, label }) => (
              <label key={value} className="flex items-start gap-2 text-sm">
                <input
                  type="radio"
                  className="mt-1"
                  name="space-downloads"
                  checked={settings.downloads === value}
                  onChange={() => save(value)}
                />
                <span>
                  {label}
                  <span className="block text-muted-foreground">
                    {describeCount(settings.people[value])}
                  </span>
                </span>
              </label>
            ))}
          </fieldset>
          {message && (
            <p
              role={message.success ? 'status' : 'alert'}
              className={
                message.success ? 'text-sm' : 'text-sm text-destructive'
              }
            >
              {message.text}
            </p>
          )}
          <div className="space-y-2 text-sm text-muted-foreground">
            <p>
              People without permission do not get attachments that the app
              cannot show, such as ZIP, PDF and Office files. They cannot read
              these files either. They can still see pictures, video and audio.
              Everyone can download what they attached themselves.
            </p>
            <p>
              This does not prevent screenshots, copying text, or taking
              pictures and video with developer tools. Files that were already
              saved are not deleted.
            </p>
          </div>
        </>
      )}
    </section>
  );
};
