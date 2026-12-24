/** A clipboard that keeps what one event put in for the next one to read. */
export class TestClipboard {
  private readonly data = new Map<string, string>();
  readonly files: File[] = [];
  getData(type: string) {
    return this.data.get(type === 'Text' ? 'text/plain' : type) ?? '';
  }
  setData(type: string, value: string) {
    this.data.set(type, value);
  }
  clearData() {
    this.data.clear();
  }
}

/** jsdom has no clipboard events of its own. */
export const fireClipboard = (
  target: Element,
  type: 'copy' | 'cut' | 'paste',
  clipboard: TestClipboard
) => {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: clipboard });
  target.dispatchEvent(event);
  return event;
};
