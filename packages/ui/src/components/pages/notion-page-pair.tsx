import { useId, useState } from 'react';

import { Button } from '@colanode/ui/components/ui/button';

import { NotionPageText } from './notion-page-text';

export type PageSlot = {
  id: string;
  path: string;
  text: string;
  reason?: string;
};
function SlotPicker({
  side,
  slots,
  selected,
  onSelect,
}: {
  side: string;
  slots: PageSlot[];
  selected?: PageSlot;
  onSelect: (id: string) => void;
}) {
  const group = useId();
  return (
    <div className="min-w-0 space-y-2">
      <label className="block text-sm font-medium">
        {side} block
        <select
          className="mt-1 block h-9 w-full min-w-0 rounded-md border border-input bg-background px-2 font-normal"
          value={selected?.id ?? ''}
          onChange={(e) => onSelect(e.target.value)}
        >
          <option value="">Choose a block</option>
          {slots.map((slot, i) => (
            <option key={slot.id} value={slot.id}>
              {i + 1}. {slot.path} · {slot.text.slice(0, 70)}
            </option>
          ))}
        </select>
      </label>
      {slots.length > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer text-muted-foreground">
            Read {slots.length} {slots.length === 1 ? 'block' : 'blocks'}
          </summary>
          <div className="max-h-56 space-y-2 overflow-y-auto p-1">
            {slots.map((slot, i) => (
              <label
                key={slot.id}
                className="flex cursor-pointer items-start gap-2 rounded border bg-background p-2 has-checked:border-ring"
              >
                <input
                  type="radio"
                  className="mt-1 shrink-0"
                  name={group}
                  value={slot.id}
                  checked={slot === selected}
                  onChange={() => onSelect(slot.id)}
                />
                <NotionPageText
                  label={i + 1 + '. ' + slot.path}
                  text={slot.text}
                  other={null}
                />
              </label>
            ))}
          </div>
        </details>
      )}
      {selected && (
        <NotionPageText
          label={selected.path}
          text={selected.text}
          other={null}
        />
      )}
    </div>
  );
}
export function NotionPagePair({
  allowPair,
  expanded,
  local,
  remote,
  onPair,
  canPush,
  onAppend,
}: {
  canPush: boolean;
  onAppend: (slot: PageSlot, direction: 'pull' | 'push') => void;
  allowPair: boolean;
  expanded: boolean;
  local: PageSlot[];
  remote: PageSlot[];
  onPair: (a: PageSlot, b: PageSlot) => void;
}) {
  const [open, setOpen] = useState(expanded);
  const [a, setA] = useState(''),
    [b, setB] = useState('');
  const left = local.find((slot) => slot.id === a),
    right = remote.find((slot) => slot.id === b);
  if (!local.length && !remote.length) return null;
  return (
    <details
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      className="min-w-0 space-y-3 rounded-lg bg-muted/50 p-3"
    >
      <summary className="cursor-pointer text-sm font-semibold">
        Unpaired blocks · {local.length} in Tsuzunowa, {remote.length} in Notion
      </summary>
      <p className="text-sm text-muted-foreground">
        Pair matching passages without changing either text, or select one block
        to copy to the other page’s end.
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <SlotPicker
          side="Tsuzunowa"
          slots={local}
          selected={left}
          onSelect={setA}
        />
        <SlotPicker
          side="Notion"
          slots={remote}
          selected={right}
          onSelect={setB}
        />
      </div>
      <div className="flex flex-wrap gap-2">
        {right && !left && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              onAppend(right, 'pull');
              setB('');
            }}
          >
            Append to Tsuzunowa
          </Button>
        )}
        {left && !right && canPush && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              onAppend(left, 'push');
              setA('');
            }}
          >
            Append to Notion
          </Button>
        )}
        <Button
          size="sm"
          variant="outline"
          disabled={!left || !right || !allowPair}
          onClick={() => {
            if (left && right) {
              onPair(left, right);
              setOpen(false);
              setA('');
              setB('');
            }
          }}
        >
          Pair blocks
        </Button>
      </div>
    </details>
  );
}
