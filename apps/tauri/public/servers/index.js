const call = (name, args) => window.__TAURI_INTERNALS__.invoke(name, args);
const find = (query) => document.querySelector(query);

const act = async (work) => {
  find('#problem').textContent = '';
  try {
    await work();
  } catch (error) {
    find('#problem').textContent = String(error);
  }
};

const button = (text, work, name) => {
  const made = document.createElement('button');
  made.textContent = text;
  if (name) made.className = name;
  made.addEventListener('click', () => act(work));
  return made;
};

const row = (server, moving) => {
  const item = document.createElement('li');
  const name = document.createElement('span');
  name.textContent = server.origin.replace('https://', '');
  item.append(name);
  const isOlder =
    server.receives === 'outdated' ||
    (moving?.isWorkspace && server.receives === 'yes' && !server.workspaces);
  if (moving && (isOlder || server.receives === 'on-demand')) {
    const reason = document.createElement('small');
    const what = moving.isWorkspace ? 'a whole workspace' : 'pages';
    reason.textContent = isOlder
      ? `Has to be updated before it can take ${what}`
      : `Cannot take ${what}, because it keeps no pages on this device`;
    item.append(reason);
    return item;
  }
  if (moving) {
    const args = { id: moving.id, server: server.id };
    item.append(button('Move here', () => call('move_send', args)));
    return item;
  }
  const remove = button(
    'Remove',
    () => {
      name.textContent =
        'Remove it? Changes that have not reached the server yet are lost.';
      item.replaceChildren(
        name,
        button('Keep', show),
        button('Remove', async () => {
          await call('server_remove', { id: server.id });
          await show();
        })
      );
    },
    'quiet'
  );
  item.append(
    remove,
    button('Open', () => call('server_show', { id: server.id }))
  );
  return item;
};

// The app calls this again when a page from a library arrives.
const show = () =>
  act(async () => {
    const { problem, servers, waiting } = await call('servers_state');
    if (problem) find('#problem').textContent = problem;
    const [moving] = waiting;
    find('#waiting').hidden = !moving;
    find('#title').hidden = !!moving || !servers.length;
    if (moving) {
      find('#waiting h1').textContent =
        `Move “${moving.name}” to which server?`;
      find('#cancel').onclick = () =>
        act(async () => {
          await call('move_cancel', { id: moving.id });
          await show();
        });
    }
    find('ul').replaceChildren(...servers.map((server) => row(server, moving)));
  });
window.show = show;

const showList = () => {
  find('form').addEventListener('submit', (event) => {
    event.preventDefault();
    act(async () => {
      const server = await call('server_add', {
        address: find('#address').value,
      });
      find('#address').value = '';
      if (find('#waiting').hidden) await call('server_show', { id: server.id });
      else await show();
    });
  });
  return show();
};

showList();
