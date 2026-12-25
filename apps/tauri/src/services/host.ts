/** What the Rust side says when a command fails. */
type Failure = { code: string; message: string };

export class HostError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'HostError';
  }
}

/** Calls the Rust side. Passed around, because a worker has to go through a page. */
export type Invoke = <T>(
  command: string,
  args?: Record<string, unknown> | Uint8Array,
  headers?: Record<string, string>
) => Promise<T>;

type Tauri = {
  core: {
    invoke<T>(
      command: string,
      args?: Record<string, unknown> | Uint8Array,
      options?: { headers: Record<string, string> }
    ): Promise<T>;
    convertFileSrc(path: string): string;
  };
};

const tauri = () => (globalThis as unknown as { __TAURI__: Tauri }).__TAURI__;

export const invoke: Invoke = async (command, args, headers) => {
  try {
    return await tauri().core.invoke(
      command,
      args,
      headers ? { headers } : undefined
    );
  } catch (error) {
    const { code, message } = error as Partial<Failure>;
    throw code && message
      ? new HostError(code, message)
      : new Error(`${error}`);
  }
};

/** An address the page can show an attachment from. */
export const fileUrl = (path: string) => tauri().core.convertFileSrc(path);

const chunk = 0x8000;

export const encodeBytes = (bytes: Uint8Array): string => {
  let text = '';
  for (let at = 0; at < bytes.length; at += chunk)
    text += String.fromCharCode(...bytes.subarray(at, at + chunk));
  return btoa(text);
};

export const decodeBytes = (encoded: string): Uint8Array =>
  Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
