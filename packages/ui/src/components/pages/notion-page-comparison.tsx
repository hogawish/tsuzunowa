import type {
  NotionPageComparison,
  NotionPageDifference,
  NotionPageOutline,
  NotionPageSelection,
  NotionPageSide,
  NotionPageSlot,
  NotionPagePairStatus,
} from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';

import { NotionPagePair, type PageSlot } from './notion-page-pair';
import { NotionPageRow } from './notion-page-row';

const statuses: Record<NotionPagePairStatus | 'accepted-difference', string> = {
  unbased: 'No baseline',
  same: 'Same text',
  'accepted-difference': 'Different texts · unchanged since baseline',
  'local-change': 'Changed in Tsuzunowa',
  'notion-change': 'Changed in Notion',
  conflict: 'Conflict · both changed',
  unavailable: 'Unavailable',
};
export function Differences({ items }: { items: NotionPageDifference[] }) {
  if (!items.length) return null;
  return (
    <details className="my-2 rounded-md border px-3 py-2 text-sm [overflow-wrap:anywhere]">
      <summary className="cursor-pointer font-medium">
        Conversion notes ({items.length})
      </summary>
      <ul className="mt-2 list-disc space-y-1 pl-4">
        {items.map((item, i) => (
          <li key={i}>
            {item.side === 'local'
              ? 'Tsuzunowa · '
              : item.side === 'notion'
                ? 'Notion · '
                : ''}
            {item.message}
          </li>
        ))}
      </ul>
    </details>
  );
}
function Outline({
  nodes,
  slots,
  append,
}: {
  nodes: NotionPageOutline[];
  slots: Map<string, NotionPageSlot>;
  append?: (id: string) => void;
}) {
  return (
    <ol className="space-y-2 border-l pl-2">
      {nodes.map((node) => {
        const slot = node.slotId ? slots.get(node.slotId) : undefined;
        return (
          <li key={node.id} className="text-sm [overflow-wrap:anywhere]">
            <span className="text-xs text-muted-foreground">
              {node.kind}
              {!node.supported && ' · Unsupported'}
            </span>
            <p className="whitespace-pre-wrap">{slot?.text ?? node.label}</p>
            {node.supported && node.children.length > 0 && append && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => append(node.id)}
              >
                Copy group to page end
              </Button>
            )}
            {node.children.length > 0 && (
              <Outline nodes={node.children} slots={slots} append={append} />
            )}
          </li>
        );
      })}
    </ol>
  );
}
const slotMap = (side: NotionPageSide) =>
  new Map(side.slots.map((slot) => [slot.id, slot]));
const present = (slot: NotionPageSlot): PageSlot => ({
  id: slot.id,
  text: slot.text,
  path: [...slot.path, slot.kind].join(' / '),
});
export function Comparison({
  data,
  selections,
  change,
  canEdit,
  canPush,
  pair,
  baseline,
}: {
  data: NotionPageComparison;
  selections: NotionPageSelection[];
  change: (next: NotionPageSelection[]) => void;
  canEdit: boolean;
  canPush: boolean;
  pair: (a: string, b: string) => void;
  baseline: (id: string) => void;
}) {
  const local = slotMap(data.local),
    remote = slotMap(data.notion);
  const usedA = new Set(data.pairs.map((p) => p.localSlotId)),
    usedB = new Set(data.pairs.map((p) => p.notionSlotId));
  const choices = new Map(selections.map((s) => [s.pairId, s]));
  const extras = selections.filter((s) => s.mode === 'append');
  const sides = [data.local, data.notion];
  const notes = [
    ...data.differences,
    ...sides.flatMap((side) => [
      ...side.differences,
      ...side.slots.flatMap((s) => s.differences),
    ]),
  ];
  const append = (selection: NotionPageSelection) => {
    if (
      !extras.some(
        (s) =>
          s.direction === selection.direction &&
          s.sourceSlotId === selection.sourceSlotId &&
          s.sourceOutlineId === selection.sourceOutlineId
      )
    )
      change([...selections, selection]);
  };
  return (
    <div className="mt-3 min-w-0 space-y-3">
      <details className="text-sm">
        <summary className="cursor-pointer">
          Both pages · including unsupported blocks
        </summary>
        <div className="mt-2 grid gap-3 sm:grid-cols-2">
          {sides.map((side, i) => (
            <div key={i} className="min-w-0">
              <h4 className="mb-2 font-medium">{i ? 'Notion' : 'Tsuzunowa'}</h4>
              <Outline
                nodes={side.outline}
                slots={i ? remote : local}
                append={
                  canEdit && (i || canPush)
                    ? (id) =>
                        append({
                          direction: i ? 'pull' : 'push',
                          mode: 'append',
                          sourceOutlineId: id,
                        })
                    : undefined
                }
              />
            </div>
          ))}
        </div>
      </details>
      <Differences items={notes} />
      {canEdit && (
        <fieldset className="min-w-0">
          <NotionPagePair
            key={data.id}
            allowPair={!selections.length}
            expanded={!data.pairs.length}
            local={data.local.slots
              .filter((s) => s.supported && !usedA.has(s.id))
              .map(present)}
            remote={data.notion.slots
              .filter((s) => s.supported && !usedB.has(s.id))
              .map(present)}
            canPush={canPush}
            onPair={(a, b) => pair(a.id, b.id)}
            onAppend={(slot, direction) =>
              append({ direction, mode: 'append', sourceSlotId: slot.id })
            }
          />
        </fieldset>
      )}
      {extras.map((s, i) => (
        <div className="rounded-md border p-2 text-sm" key={i}>
          Append to {s.direction === 'pull' ? 'Tsuzunowa' : 'Notion'} ·{' '}
          {s.sourceSlotId
            ? (s.direction === 'pull' ? remote : local).get(s.sourceSlotId)
                ?.text
            : 'Selected group'}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => change(selections.filter((item) => item !== s))}
          >
            Remove
          </Button>
        </div>
      ))}
      {data.pairs.map((p, i) => {
        const a = local.get(p.localSlotId),
          b = remote.get(p.notionSlotId);
        const choice = choices.get(p.id);
        const unsupported =
          !a?.supported || !b?.supported || p.status === 'unavailable';
        const status =
          p.status === 'same' && a?.text !== b?.text
            ? 'Different texts · unchanged since baseline'
            : statuses[p.status];
        return (
          <div key={p.id}>
            <NotionPageRow
              number={i + 1}
              local={a?.text ?? null}
              remote={b?.text ?? null}
              localPath={a ? present(a).path : ''}
              remotePath={b ? present(b).path : ''}
              status={status}
              canEdit={canEdit}
              canPush={canPush}
              reason={
                unsupported
                  ? 'Unsupported or missing block. No changes will be made.'
                  : undefined
              }
              choice={
                choice
                  ? {
                      direction: choice.direction,
                      text:
                        choice.editedText ??
                        (choice.direction === 'pull' ? b : a)?.text ??
                        '',
                    }
                  : undefined
              }
              onChoose={(value) => {
                const rest = selections.filter((s) => s.pairId !== p.id);
                if (value)
                  rest.push({
                    pairId: p.id,
                    mode: 'update',
                    direction: value.direction,
                    ...(value.text !==
                      (value.direction === 'pull' ? b : a)?.text && {
                      editedText: value.text,
                    }),
                  });
                change(rest);
              }}
            />
            {canEdit && !unsupported && (
              <details className="mt-1 text-sm">
                <summary className="cursor-pointer text-muted-foreground">
                  Comparison baseline
                </summary>
                <p className="my-2">
                  Remember the current versions separately. Neither text
                  changes, even if they differ.
                </p>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!!selections.length}
                  onClick={() => baseline(p.id)}
                >
                  Accept both as baseline
                </Button>
              </details>
            )}
          </div>
        );
      })}
    </div>
  );
}
