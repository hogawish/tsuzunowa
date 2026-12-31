// Runs in the pages of a server, before anything of theirs.
(() => {
  if (window !== window.top || location.origin !== '__ORIGIN__') return;
  const host = window.chrome.webview;
  const waiting = new Map();
  const arrivals = new Set();
  let last = 0;
  // Tauri listens to the same messages. An object, or text it does not know,
  // makes it fail before this app hears of it. With a key that is not its own
  // it drops the message.
  const forTauri = {
    cmd: '',
    callback: 0,
    error: 0,
    payload: null,
    __TAURI_INVOKE_KEY__: '',
  };
  const ask = (op, id, more) =>
    new Promise((resolve, reject) => {
      const call = ++last;
      waiting.set(call, { resolve, reject });
      host.postMessage(
        JSON.stringify({ ...forTauri, ...more, moves: call, op, id })
      );
    });
  const answer = ({ call, error, value }, bytes) => {
    const caller = waiting.get(call);
    waiting.delete(call);
    if (error) caller?.reject(new Error(error));
    else caller?.resolve(bytes ?? value);
  };
  host.addEventListener('message', ({ data }) => {
    if (data?.moves === 'arrived') arrivals.forEach((call) => call());
    else if (data?.moves === 'answer') answer(data);
  });
  host.addEventListener('sharedbufferreceived', (event) => {
    const data = event.additionalData;
    if (data?.moves !== 'answer') return;
    const shared = event.getBuffer();
    const bytes = shared.slice(0, data.length);
    host.releaseBuffer(shared);
    answer(data, bytes);
  });
  window.tsuzunowaMoves = Object.freeze({
    list: () => ask('list'),
    onArrive: (call) => {
      arrivals.add(call);
      return () => void arrivals.delete(call);
    },
    readFile: (id, offset, length) => ask('readFile', id, { offset, length }),
    readProgress: (id) => ask('readProgress', id),
    writeProgress: (id, text) => ask('writeProgress', id, { text }),
    isCancelled: (id) => ask('isCancelled', id),
    finish: (id, received) => ask('finish', id, { received }),
    cancel: (id) => ask('cancel', id),
    clean: (id) => ask('clean', id),
    setReceiving: (receiving, workspaces = false) =>
      ask('setReceiving', '', { receiving, workspaces }),
    listWorkspaces: () => ask('listWorkspaces'),
    prepare: (id) => ask('prepare', id),
    opened: (id) => ask('opened', id),
  });
})();
