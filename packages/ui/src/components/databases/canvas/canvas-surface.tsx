import { useRef, useState, type PointerEvent, type ReactNode } from 'react';

import type {
  CanvasOperation,
  CanvasPosition,
  DatabaseCanvas,
} from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import { Input } from '@colanode/ui/components/ui/input';
import {
  CANVAS_CARD_HEIGHT,
  CANVAS_CARD_WIDTH,
  canvasConnectionPoints,
  defaultCanvasPosition,
  moveCanvasPosition,
} from '@colanode/ui/lib/database-canvas';

export interface CanvasCard {
  id: string;
  name: string;
  details?: ReactNode;
}

interface Props {
  records: CanvasCard[];
  canvas?: DatabaseCanvas;
  canEdit: boolean;
  onChange: (operation: CanvasOperation) => Promise<void>;
  renderLink: (record: CanvasCard) => ReactNode;
}

export const CanvasSurface = ({
  records,
  canvas,
  canEdit,
  onChange,
  renderLink,
}: Props) => {
  const [zoom, setZoom] = useState(1);
  const [raised, setRaised] = useState('');
  const [preview, setPreview] = useState<{
    id: string;
    position: CanvasPosition;
  } | null>(null);
  const [source, setSource] = useState('');
  const [target, setTarget] = useState('');
  const [label, setLabel] = useState('');
  const [selected, setSelected] = useState('');
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const drag = useRef<{
    id: string;
    pointerId: number;
    x: number;
    y: number;
    start: CanvasPosition;
    next: CanvasPosition;
  } | null>(null);
  const editable = canEdit && !pending;
  const positions = new Map(
    records.map((record, index) => [
      record.id,
      preview?.id === record.id
        ? preview.position
        : (canvas?.positions?.[record.id] ?? defaultCanvasPosition(index)),
    ])
  );
  // No hidden/missing record names or connection labels are rendered.
  const connections = Object.entries(canvas?.connections ?? {}).filter(
    ([, edge]) => positions.has(edge.source) && positions.has(edge.target)
  );
  const selectedConnection = connections.find(([id]) => id === selected)?.[1];
  const width = Math.max(
    1200,
    ...[...positions.values()].map((p) => p.x + CANVAS_CARD_WIDTH + 100)
  );
  const height = Math.max(
    640,
    ...[...positions.values()].map((p) => p.y + CANVAS_CARD_HEIGHT + 100)
  );

  const save = async (operation: CanvasOperation) => {
    if (!canEdit || pending) return;
    setPending(true);
    setError('');
    setStatus('Saving layout…');
    try {
      await onChange(operation);
      setStatus('Saved on this device · sync queued');
    } catch (e) {
      setStatus('');
      setError(e instanceof Error ? e.message : 'Could not save the layout.');
    } finally {
      setPending(false);
      setPreview(null);
    }
  };
  const selectConnection = (id: string) => {
    const edge = canvas?.connections?.[id];
    if (!edge) return;
    setSelected(id);
    setSource(edge.source);
    setTarget(edge.target);
    setLabel(edge.label);
  };
  const endDrag = (
    event: PointerEvent<HTMLButtonElement>,
    cancelled: boolean
  ) => {
    const active = drag.current;
    if (!active || active.pointerId !== event.pointerId) return;
    drag.current = null;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
    if (
      cancelled ||
      (active.next.x === active.start.x && active.next.y === active.start.y)
    ) {
      setPreview(null);
      return;
    }
    void save({ action: 'move', recordId: active.id, position: active.next });
  };

  return (
    <div className="flex flex-col gap-2 py-3" aria-label="Record canvas">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <Button
          size="sm"
          variant="outline"
          aria-label="Zoom out"
          onClick={() => setZoom((v) => Math.max(0.25, v - 0.1))}
        >
          −
        </Button>
        <Button
          size="sm"
          variant="ghost"
          aria-label="Reset zoom"
          onClick={() => setZoom(1)}
        >
          {Math.round(zoom * 100)}%
        </Button>
        <Button
          size="sm"
          variant="outline"
          aria-label="Zoom in"
          onClick={() => setZoom((v) => Math.min(2, v + 0.1))}
        >
          +
        </Button>
        <span className="text-muted-foreground">
          {canEdit
            ? 'Drag the card handle. Arrow keys move a focused handle. Scroll to explore.'
            : 'Read-only canvas · scroll and zoom to explore.'}
        </span>
        <span role="status" aria-live="polite">
          {status}
        </span>
      </div>
      {error && (
        <div role="alert" className="text-sm text-destructive">
          {error}
        </div>
      )}
      {canEdit && (
        <form
          className="flex flex-wrap items-end gap-2 rounded-md border bg-muted/20 p-3 text-xs"
          onSubmit={(event) => {
            event.preventDefault();
            if (
              !editable ||
              !positions.has(source) ||
              !positions.has(target) ||
              source === target
            )
              return;
            void save({
              action: 'connect',
              id: selectedConnection ? selected : crypto.randomUUID(),
              connection: { source, target, label: label.trim() },
            });
          }}
        >
          <label className="flex flex-col gap-1">
            Saved connection
            <select
              aria-label="Saved connection"
              className="h-8 max-w-52 rounded border bg-background px-2"
              value={selected}
              disabled={!editable}
              onChange={(e) => {
                if (e.target.value) selectConnection(e.target.value);
                else {
                  setSelected('');
                  setSource('');
                  setTarget('');
                  setLabel('');
                }
              }}
            >
              <option value="">New connection</option>
              {connections.map(([id, edge]) => (
                <option key={id} value={id}>
                  {edge.label || 'Unlabeled'} ·{' '}
                  {records.find((r) => r.id === edge.source)?.name} →{' '}
                  {records.find((r) => r.id === edge.target)?.name}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            From
            <select
              aria-label="Connection source"
              className="h-8 max-w-52 rounded border bg-background px-2"
              value={source}
              disabled={!editable}
              onChange={(e) => {
                setSource(e.target.value);
                setSelected('');
              }}
            >
              <option value="">Choose a record</option>
              {records.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name || 'Unnamed'}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            To
            <select
              aria-label="Connection target"
              className="h-8 max-w-52 rounded border bg-background px-2"
              value={target}
              disabled={!editable}
              onChange={(e) => {
                setTarget(e.target.value);
                setSelected('');
              }}
            >
              <option value="">Choose a record</option>
              {records.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name || 'Unnamed'}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            Label
            <Input
              aria-label="Connection label"
              className="h-8 w-48"
              maxLength={200}
              value={label}
              disabled={!editable}
              onChange={(e) => setLabel(e.target.value)}
            />
          </label>
          <Button
            type="submit"
            size="sm"
            disabled={
              !editable ||
              !positions.has(source) ||
              !positions.has(target) ||
              source === target
            }
          >
            {selectedConnection ? 'Save label' : 'Add connection'}
          </Button>
          {selectedConnection && (
            <>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!editable}
                onClick={() => {
                  void save({ action: 'disconnect', id: selected });
                  setSelected('');
                }}
              >
                Remove connection
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => {
                  setSelected('');
                  setSource('');
                  setTarget('');
                  setLabel('');
                }}
              >
                Cancel selection
              </Button>
            </>
          )}
        </form>
      )}
      <div
        className="relative h-[600px] w-full overflow-auto rounded-lg border bg-muted/20"
        tabIndex={0}
        aria-label="Canvas viewport"
      >
        <div style={{ width: width * zoom, height: height * zoom }}>
          <div
            className="relative origin-top-left"
            style={{
              width,
              height,
              transform: `scale(${zoom})`,
              backgroundImage:
                'radial-gradient(var(--color-border) 1px, transparent 1px)',
              backgroundSize: '24px 24px',
            }}
          >
            <svg
              width={width}
              height={height}
              className="absolute inset-0"
              aria-label="Record connections"
            >
              {connections.map(([id, edge]) => {
                const p = canvasConnectionPoints(
                  positions.get(edge.source)!,
                  positions.get(edge.target)!
                );
                const active = selected === id;
                const dx = p.x2 - p.x1,
                  dy = p.y2 - p.y1;
                const length = Math.hypot(dx, dy) || 1;
                const curve =
                  'M ' +
                  p.x1 +
                  ' ' +
                  p.y1 +
                  ' Q ' +
                  ((p.x1 + p.x2) / 2 - (dy / length) * 24) +
                  ' ' +
                  ((p.y1 + p.y2) / 2 + (dx / length) * 24) +
                  ' ' +
                  p.x2 +
                  ' ' +
                  p.y2;
                return (
                  <g key={id}>
                    <path
                      d={curve}
                      fill="none"
                      stroke={
                        active
                          ? 'var(--color-primary)'
                          : 'var(--color-muted-foreground)'
                      }
                      strokeWidth={active ? 3 : 2}
                    />
                    <path
                      d={curve}
                      fill="none"
                      stroke="transparent"
                      strokeWidth={18}
                      role="button"
                      tabIndex={0}
                      aria-label={`Connection: ${edge.label || 'Unlabeled'}`}
                      style={{ cursor: 'pointer' }}
                      onClick={() => selectConnection(id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          selectConnection(id);
                        }
                      }}
                    />
                    {edge.label && (
                      <text
                        x={(p.x1 + p.x2) / 2}
                        y={(p.y1 + p.y2) / 2 - 10}
                        textAnchor="middle"
                        fill="currentColor"
                        stroke="var(--color-background)"
                        strokeWidth={5}
                        paintOrder="stroke"
                        fontSize={13}
                        style={{ pointerEvents: 'none' }}
                      >
                        {edge.label}
                      </text>
                    )}
                  </g>
                );
              })}
            </svg>
            {records.map((record) => {
              const position = positions.get(record.id)!;
              return (
                <article
                  key={record.id}
                  data-record-id={record.id}
                  onFocusCapture={() => setRaised(record.id)}
                  onPointerDownCapture={() => setRaised(record.id)}
                  className="absolute flex flex-col overflow-hidden rounded-lg border bg-card text-card-foreground shadow-sm"
                  style={{
                    zIndex: raised === record.id ? 1 : 0,
                    left: position.x,
                    top: position.y,
                    width: CANVAS_CARD_WIDTH,
                    height: CANVAS_CARD_HEIGHT,
                  }}
                >
                  <button
                    type="button"
                    disabled={!editable}
                    aria-label={`Move ${record.name || 'Unnamed'}`}
                    className="h-7 shrink-0 cursor-grab touch-none border-b bg-muted/50 text-xs text-muted-foreground active:cursor-grabbing disabled:cursor-default"
                    onPointerDown={(event) => {
                      if (!editable || event.button !== 0) return;
                      event.preventDefault();
                      drag.current = {
                        id: record.id,
                        pointerId: event.pointerId,
                        x: event.clientX,
                        y: event.clientY,
                        start: position,
                        next: position,
                      };
                      event.currentTarget.setPointerCapture(event.pointerId);
                    }}
                    onPointerMove={(event) => {
                      const active = drag.current;
                      if (
                        !active ||
                        active.id !== record.id ||
                        active.pointerId !== event.pointerId
                      )
                        return;
                      active.next = moveCanvasPosition(
                        active.start,
                        event.clientX - active.x,
                        event.clientY - active.y,
                        zoom
                      );
                      setPreview({ id: record.id, position: active.next });
                    }}
                    onPointerUp={(e) => endDrag(e, false)}
                    onPointerCancel={(e) => endDrag(e, true)}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape') {
                        drag.current = null;
                        setPreview(null);
                        return;
                      }
                      const delta = {
                        ArrowLeft: [-1, 0],
                        ArrowRight: [1, 0],
                        ArrowUp: [0, -1],
                        ArrowDown: [0, 1],
                      }[event.key];
                      if (!delta || !editable) return;
                      event.preventDefault();
                      const step = event.shiftKey ? 40 : 10;
                      void save({
                        action: 'move',
                        recordId: record.id,
                        position: moveCanvasPosition(
                          position,
                          delta[0]! * step,
                          delta[1]! * step,
                          1
                        ),
                      });
                    }}
                  >
                    ⠿
                  </button>
                  <div className="min-w-0 p-3">
                    <div className="truncate font-medium">
                      {renderLink(record)}
                    </div>
                    <div className="mt-2 line-clamp-2 text-xs text-muted-foreground">
                      {record.details}
                    </div>
                  </div>
                </article>
              );
            })}
            {!records.length && (
              <p className="absolute left-12 top-12 text-sm text-muted-foreground">
                No records match this view.
              </p>
            )}
          </div>
        </div>
      </div>
      <p className="text-xs text-muted-foreground">
        Connections describe this canvas. They do not change database relation
        fields or record permissions.
      </p>
    </div>
  );
};
