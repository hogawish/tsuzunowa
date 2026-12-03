import type { CanvasPosition } from '@colanode/core';

export const CANVAS_CARD_WIDTH = 224;
export const CANVAS_CARD_HEIGHT = 120;

export const defaultCanvasPosition = (index: number): CanvasPosition => ({
  x: 48 + (index % 3) * 320,
  y: 48 + Math.floor(index / 3) * 220,
});

export const moveCanvasPosition = (
  start: CanvasPosition,
  dx: number,
  dy: number,
  zoom: number
): CanvasPosition => ({
  x: Math.min(100000, Math.max(0, Math.round(start.x + dx / zoom))),
  y: Math.min(100000, Math.max(0, Math.round(start.y + dy / zoom))),
});

// Intersect the connecting segment with each card's rectangular perimeter.
export const canvasConnectionPoints = (
  source: CanvasPosition,
  target: CanvasPosition
) => {
  const dx = target.x - source.x,
    dy = target.y - source.y;
  const halfW = CANVAS_CARD_WIDTH / 2,
    halfH = CANVAS_CARD_HEIGHT / 2;
  const factor =
    dx === 0 && dy === 0
      ? 0
      : Math.min(
          dx ? halfW / Math.abs(dx) : Infinity,
          dy ? halfH / Math.abs(dy) : Infinity,
          0.5
        );
  return {
    x1: source.x + halfW + dx * factor,
    y1: source.y + halfH + dy * factor,
    x2: target.x + halfW - dx * factor,
    y2: target.y + halfH - dy * factor,
  };
};
