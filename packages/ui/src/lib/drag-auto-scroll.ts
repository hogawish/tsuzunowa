// How far from the edge scrolling starts, and how fast it gets at the edge.
// Chrome adds some speed of its own in the last 20px or so.
const EDGE = 80;
const MAX_SPEED = 900; // px per second
// Browsers repeat `dragover` while the pointer rests, at least every 350ms or
// so. Silence for longer means the pointer has left the window.
const SILENCE = 700;

/**
 * Scroll speed in px per second for a pointer at `y`: nothing in the middle,
 * faster the closer to an edge, and full speed on or past it.
 */
export const edgeScrollSpeed = (
  y: number,
  frame: { top: number; bottom: number }
) => {
  // A low frame keeps a still area in the middle to drop into.
  const edge = Math.min(EDGE, (frame.bottom - frame.top) / 4);
  if (edge <= 0) return 0;
  const depth = (distance: number) =>
    Math.min(1, Math.max(0, 1 - distance / edge));
  const up = depth(y - frame.top);
  const down = depth(frame.bottom - y);
  const pull = up > down ? -up : down;
  return pull * Math.abs(pull) * MAX_SPEED;
};

/**
 * Scroll `viewport` while something is dragged near its top or bottom edge.
 * Ends by itself with the drag; call the returned function to end it earlier.
 */
export const startDragAutoScroll = (viewport: HTMLElement) => {
  let pointer: { x: number; y: number; at: number } | null = null;
  let last: number | null = null;
  // scrollTop is rounded, so slow scrolling would never add up to a pixel.
  let rest = 0;
  let frame = requestAnimationFrame(step);

  function step(now: number) {
    frame = requestAnimationFrame(step);
    const elapsed = last === null ? 0 : Math.min(now - last, 50);
    last = now;

    if (!pointer || performance.now() - pointer.at > SILENCE) {
      rest = 0;
      return;
    }
    const box = viewport.getBoundingClientRect();
    if (
      pointer.x < box.left ||
      pointer.x > box.right ||
      pointer.y < box.top ||
      pointer.y > box.bottom
    ) {
      rest = 0;
      return;
    }

    const speed = edgeScrollSpeed(pointer.y, box);
    if (!speed) {
      rest = 0;
      return;
    }
    rest += (speed * elapsed) / 1000;
    const whole = Math.trunc(rest);
    if (!whole) return;
    rest -= whole;
    viewport.scrollTop += whole;
  }

  // Listening on the window, before anything on the page, keeps this working
  // over embedded databases and other blocks that handle drags themselves.
  const events = new AbortController();
  const options = { capture: true, signal: events.signal };
  const stop = () => {
    cancelAnimationFrame(frame);
    events.abort();
  };

  window.addEventListener(
    'dragover',
    (event) => {
      // A different page or modal can cover this viewport while sharing its
      // coordinates. Only scroll when the drag is over this viewport.
      pointer = event.composedPath().includes(viewport)
        ? { x: event.clientX, y: event.clientY, at: performance.now() }
        : null;
    },
    options
  );
  window.addEventListener('drop', stop, options);
  window.addEventListener('dragend', stop, options);
  window.addEventListener('blur', stop, options);
  // The pointer only moves or presses again once the drag is over. This covers
  // a `dragend` lost because its source left the page while it was dragged.
  window.addEventListener('pointermove', stop, options);
  window.addEventListener('pointerdown', stop, options);

  return stop;
};
