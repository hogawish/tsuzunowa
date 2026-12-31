// Runs in the pages of a server, before anything of theirs. It says what the
// list of workspaces is to show for this server, and asks for that list. The
// app answers nothing: what else is in the list is not for the server.
(() => {
  if (window !== window.top || location.origin !== '__ORIGIN__') return;
  const host = window.chrome.webview;
  const say = (shell, more) =>
    host.postMessage(JSON.stringify({ ...more, shell }));
  const openers = new Set();
  let buttons = 0;
  let button;
  host.addEventListener('message', ({ data }) => {
    if (data?.shell === 'open') openers.forEach((call) => call(data.to));
  });
  const openList = ({ x, y }) => say('list', { x, y });
  window.tsuzunowaShell = Object.freeze({
    openList,
    setWorkspaces: (workspaces, canCreate, open) =>
      say('workspaces', { workspaces, canCreate, open }),
    /** Called with the path of a page of this server. */
    onOpen: (call) => {
      openers.add(call);
      return () => void openers.delete(call);
    },
    /** While the page has a button of its own for the list. */
    hasButton: () => {
      buttons++;
      show();
      return () => {
        buttons--;
        show();
      };
    },
  });
  // Without one, nobody could leave this server: before a person signed in,
  // and in a web app that knows nothing of the list.
  const show = () => {
    if (!button) return;
    button.style.display = buttons > 0 ? 'none' : 'block';
  };
  const add = () => {
    button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Workspaces';
    Object.assign(button.style, {
      position: 'fixed',
      top: '8px',
      left: 'calc(50% + 44px)',
      zIndex: '2147483647',
      padding: '3px 10px',
      border: '1px solid #a3a3a3',
      borderRadius: '6px',
      background: '#fff',
      color: '#252525',
      font: '12px "Segoe UI", sans-serif',
      cursor: 'pointer',
    });
    button.addEventListener('click', () => {
      const { left, bottom } = button.getBoundingClientRect();
      openList({ x: left, y: bottom + 4 });
    });
    show();
    document.documentElement.append(button);
  };
  // Not for the moment that the web app takes to start.
  addEventListener('load', () => setTimeout(add, 1500));
})();
