// The page exporter normally walks DOM children. A windowed table can
// supply the loaded rows in order without mounting them all at once.
export const tableExports = new WeakMap<
  HTMLElement,
  () => AsyncIterable<HTMLElement>
>();
