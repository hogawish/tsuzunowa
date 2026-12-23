import { NotionPageText } from './notion-page-text';

export type PageChoice = { direction: 'pull' | 'push'; text: string };

export function NotionPageRow({
  number,
  local,
  remote,
  status,
  reason,
  choice,
  onChoose,

  canPush,
  canEdit,
  localPath,
  remotePath,
}: {
  canEdit: boolean;
  canPush: boolean;
  localPath: string;
  remotePath: string;
  number: number;
  local: string | null;
  remote: string | null;
  status: string;
  reason?: string;
  choice?: PageChoice;
  onChoose: (choice?: PageChoice) => void;
}) {
  const pull = choice?.direction === 'pull';
  const destination = pull ? 'Tsuzunowa' : 'Notion';
  return (
    <fieldset className="min-w-0 rounded-lg border p-3">
      <legend className="px-1 text-sm font-medium">
        Block {number} · {status}
      </legend>
      <p className="mb-2 text-xs text-muted-foreground [overflow-wrap:anywhere]">
        {localPath === remotePath ? localPath : localPath + ' · ' + remotePath}
      </p>
      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
        <NotionPageText label="Tsuzunowa" text={local} other={remote} />
        <NotionPageText label="Notion" text={remote} other={local} />
      </div>
      {reason ? (
        <p className="mt-2 text-sm text-muted-foreground">{reason}</p>
      ) : (
        canEdit && (
          <>
            <label className="mt-3 flex flex-wrap items-center gap-2 border-t pt-2 text-sm">
              Change
              <select
                className="h-9 min-w-0 max-w-full rounded-md border border-input bg-background px-2"
                value={choice?.direction ?? ''}
                onChange={(e) => {
                  const value = e.target.value;
                  if (value === 'pull')
                    onChoose({ direction: 'pull', text: remote ?? '' });
                  else if (value === 'push')
                    onChoose({ direction: 'push', text: local ?? '' });
                  else onChoose();
                }}
              >
                <option value="">Skip</option>
                <option value="pull">Pull into Tsuzunowa</option>
                <option value="push" disabled={!canPush}>
                  Push to Notion
                </option>
              </select>
            </label>
            {choice && (
              <label className="mt-2 block text-sm">
                New text in {destination}
                <span className="block text-xs text-muted-foreground">
                  Editing replaces the selected text with plain text.
                </span>
                <textarea
                  aria-label={'New text in ' + destination}
                  className="mt-1 block w-full rounded-md border border-input bg-background px-3 py-2"
                  rows={3}
                  value={choice.text}
                  onChange={(e) =>
                    onChoose({ ...choice, text: e.target.value })
                  }
                />
              </label>
            )}
          </>
        )
      )}
    </fieldset>
  );
}
