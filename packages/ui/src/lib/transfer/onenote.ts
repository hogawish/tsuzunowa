type Request = {
  op: 'oneZip' | 'oneFolder' | 'oneRead' | 'oneStatus' | 'oneClose';
  id?: string;
  offset?: number;
  length?: number;
};

declare global {
  interface Window {
    tsuzunowaOneNote?: (request: Request) => Promise<unknown>;
  }
}

// Only a native picker can start a job. Its random handle belongs to one
// web view. Copy bounded parts, then release the ZIP before showing preview.
export async function convertOneNote(
  folder: boolean,
  signal: AbortSignal,
  status: (message: string) => void
) {
  const ask = window.tsuzunowaOneNote;
  if (!ask) throw new Error('OneNote import requires the desktop app.');
  status('Choose a notebook…');
  const id = await ask({ op: folder ? 'oneFolder' : 'oneZip' });
  if (typeof id !== 'string') throw new Error('Could not open the picker.');
  try {
    for (;;) {
      signal.throwIfAborted();
      const state = await ask({ op: 'oneStatus', id });
      if (state === null) return;
      if (typeof state === 'number') {
        if (
          !Number.isSafeInteger(state) ||
          state <= 0 ||
          state > 576 * 1024 * 1024
        )
          throw new Error('Invalid conversion or ZIP larger than 576 MB.');
        const bytes = new Uint8Array(state);
        let offset = 0;
        while (offset < state) {
          signal.throwIfAborted();
          status(`Reading notebook… ${Math.floor((100 * offset) / state)}%`);
          const length = Math.min(4 * 1024 * 1024, state - offset);
          const part = await ask({ op: 'oneRead', id, offset, length });
          if (!(part instanceof ArrayBuffer) || part.byteLength !== length)
            throw new Error('Incomplete OneNote conversion.');
          bytes.set(new Uint8Array(part), offset);
          offset += length;
        }
        signal.throwIfAborted();
        return bytes;
      }
      if (state === 'converting') status('Converting notebook…');
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  } finally {
    await ask({ op: 'oneClose', id }).catch(() => {});
  }
}

export function registerOneNote(ask: NonNullable<Window['tsuzunowaOneNote']>) {
  window.tsuzunowaOneNote = ask;
}
