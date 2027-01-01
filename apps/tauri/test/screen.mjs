// Drives the pages of a debug build through the DevTools protocol, or those of
// the program in TSUZUNOWA_PROGRAM. That one keeps its data where a person
// would have it, so only do this on a machine without libraries.
/* global WebSocket */
import { execFileSync, spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const home = dirname(dirname(fileURLToPath(import.meta.url)));

const program = process.env.TSUZUNOWA_PROGRAM;
// Its windows open in front of the person, like those of any program.
if (program && !process.env.CI) throw new Error('Not a build machine.');
// Even beside the screen, they were in the way of somebody typing.
if (!process.env.CI && !process.env.TSUZUNOWA_ASIDE)
  throw new Error('Start it with: node test/aside.mjs <test>');

/** Where the app keeps its list of servers. A release build has one place. */
export const serversOf = (folder) =>
  program
    ? join(process.env.APPDATA, 'Tsuzunowa Servers')
    : join(folder, 'servers');

/** A debug build puts its windows beside the screen, where they would rest. */
export const awake =
  '--disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-background-timer-throttling';

/** A command of the app is refused with a text, which has no description. */
const textOf = ({ exception, text }) =>
  exception?.description ?? String(exception?.value ?? text);

/** Runs code once in a page of the web view that answers on this port. */
export const evaluateIn = async (port, isPage, expression) => {
  const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const page = pages.find((page) => page.type === 'page' && isPage(page.url));
  if (!page) throw new Error('This page is not open.');
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((done, fail) => {
    socket.addEventListener('open', done);
    socket.addEventListener('error', fail);
  });
  const answer = new Promise((done, fail) => {
    socket.addEventListener('message', ({ data }) => done(JSON.parse(data)));
    socket.addEventListener('close', () => fail(new Error('It closed.')));
  });
  const params = { expression, awaitPromise: true, returnByValue: true };
  socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params }));
  const { result } = await answer;
  socket.close();
  if (result.exceptionDetails) throw new Error(textOf(result.exceptionDetails));
  return result.result.value;
};
/** The other windows of the app: its list, its dialog, and those of servers. */
const isOther = (url) => /\/(list|blank|servers\/index)\.html/.test(url);

export const startApp = async (
  folder,
  { args = '', port = 9333, start = [] } = {}
) => {
  const debug = join(home, 'src-tauri/target/debug/tsuzunowa.exe');
  const more = `--remote-debugging-port=${port} ${awake} ${args}`;
  // The runners of GitHub work as an administrator, and WebView2 then takes
  // such arguments from a policy of the machine only.
  const hasPolicy = program && process.env.GITHUB_ACTIONS === 'true';
  const policy = (action, ...rest) => {
    const key =
      'HKLM\\Software\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments';
    const args = [action, key, '/v', basename(program), ...rest, '/f'];
    execFileSync('reg', args, { windowsHide: true });
  };
  if (hasPolicy) policy('add', '/t', 'REG_SZ', '/d', more);
  // One that is still closing, or left over from another test, would answer in
  // place of this one.
  const isTaken = () =>
    fetch(`http://127.0.0.1:${port}/json`).then(
      () => true,
      () => false
    );
  for (let tries = 0; await isTaken(); tries++) {
    if (tries > 100) throw new Error(`Another app answers on port ${port}.`);
    await sleep(100);
  }
  const child = spawn(program ?? debug, start, {
    env: {
      ...process.env,
      TSUZUNOWA_TEST_DATA: join(folder, 'data'),
      // Apart from the one of an installed app, and of another test.
      WEBVIEW2_USER_DATA_FOLDER: join(folder, 'webview'),
      // A release build does not read the first. WebView2 reads the second.
      ...(program
        ? { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: more }
        : { TSUZUNOWA_TEST_ARGS: more }),
    },
    stdio: 'ignore',
    // A debug build has a console, which what it starts then shares.
    windowsHide: true,
  });
  const exited = new Promise((done) => child.once('exit', done));

  let address;
  for (let tries = 0; !address; tries++) {
    // The first start on a new machine takes longer.
    if (tries > 600) throw new Error('The page did not appear.');
    await sleep(100);
    const pages = await fetch(`http://127.0.0.1:${port}/json`).then(
      (response) => response.json(),
      () => []
    );
    address = pages.find(
      ({ type, url }) => type === 'page' && !isOther(url)
    )?.webSocketDebuggerUrl;
  }

  const socket = new WebSocket(address);
  await new Promise((done) => socket.addEventListener('open', done));
  const waiting = new Map();
  const problems = [];
  socket.addEventListener('message', ({ data }) => {
    const { id, method, params, result, error } = JSON.parse(data);
    if (id) {
      const [resolve, reject] = waiting.get(id);
      waiting.delete(id);
      if (error) reject(new Error(error.message));
      else resolve(result);
    } else if (method === 'Runtime.exceptionThrown') {
      const { exceptionDetails: details } = params;
      problems.push(details.exception?.description ?? details.text);
    } else if (
      method === 'Runtime.consoleAPICalled' &&
      params.type === 'error'
    ) {
      const parts = params.args.map((arg) => arg.description ?? arg.value);
      problems.push(parts.join(' '));
    } else if (method === 'Log.entryAdded' && params.entry.level === 'error') {
      problems.push(`${params.entry.text} ${params.entry.url ?? ''}`);
    }
  });
  let last = 0;
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      waiting.set(++last, [resolve, reject]);
      socket.send(JSON.stringify({ id: last, method, params }));
    });
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Page.enable');
  // Typing would otherwise go nowhere while another window is in front.
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });

  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (exceptionDetails) throw new Error(textOf(exceptionDetails));
    return result.value;
  };
  /** Waits for an expression to become true, across page loads. */
  const until = async (expression, seconds = 15) => {
    const end = Date.now() + seconds * 1000;
    for (;;) {
      const value = await evaluate(`(${expression}) || null`).catch(
        () => undefined
      );
      if (value) return value;
      if (Date.now() > end) throw new Error(`Waited for: ${expression}`);
      await sleep(50);
    }
  };
  // Finds what a person would point at: the smallest visible match.
  const find = (selector, text) =>
    `[...document.querySelectorAll(${JSON.stringify(selector)})].filter((e) => {
      const box = e.getBoundingClientRect();
      const label = e.getAttribute('aria-label') || e.placeholder || e.textContent;
      return box.width && box.height && getComputedStyle(e).visibility !== 'hidden'
        && (${JSON.stringify(text ?? '')} === '' || label.trim() === ${JSON.stringify(text ?? '')});
    }).at(-1)`;
  const click = async (selector, text, options = {}) => {
    const target = find(selector, text);
    const locate = () =>
      until(`(() => { const e = ${target}; if (!e) return;
      e.scrollIntoView({ block: 'nearest' }); const b = e.getBoundingClientRect();
      return [b.x + b.width / 2, b.y + b.height / 2]; })()`);
    // Menus and dialogs slide in, and a click would miss them on the way.
    let [x, y] = await locate();
    for (let still = false; !still; ) {
      await sleep(60);
      const [left, top] = await locate();
      still = left === x && top === y;
      [x, y] = [left, top];
    }
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    const button = { x, y, button: options.button ?? 'left', clickCount: 1 };
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...button });
    await send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      ...button,
    });
  };
  const type = (text) => send('Input.insertText', { text });
  const press = async (key, code = key, keyCode = 13) => {
    const text = key === 'Enter' ? '\r' : undefined;
    const event = { key, code, windowsVirtualKeyCode: keyCode, text };
    await send('Input.dispatchKeyEvent', { type: 'keyDown', ...event });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
  };
  const picture = async (path) => {
    // A page that is covered by a server is never drawn.
    const { data } = await Promise.race([
      send('Page.captureScreenshot'),
      sleep(10_000, {}, { ref: false }),
    ]);
    if (!data) throw new Error('This page is not to be seen.');
    writeFileSync(path, Buffer.from(data, 'base64'));
  };
  /** Ends it at once, as a crash or a power cut would. */
  const kill = async () => {
    socket.close();
    child.kill();
    await exited;
  };
  /** Closes the window as a person would. */
  const close = async () => {
    await evaluate(`window.__TAURI__.window.getCurrentWindow().close()`).catch(
      () => {}
    );
    socket.close();
    await Promise.race([exited, sleep(5000)]);
    child.kill();
  };
  /** Runs code in the window with this page, such as `list.html`. */
  const inWindow = (name, expression) =>
    evaluateIn(port, (url) => url.includes(`/${name}`), expression);
  /** Picks what is so called in the list of workspaces, once it is open. */
  const pickOpen = async (name) => {
    for (let tries = 0; ; tries++) {
      const isDone = await inWindow(
        'list.html',
        `(() => {
          const found = [...document.querySelectorAll('button')]
            .find((e) => e.textContent.trim().endsWith(${JSON.stringify(name)}));
          found?.click();
          return !!found;
        })()`
      ).catch(() => false);
      if (isDone) return;
      if (tries > 100) throw new Error(`Not in the list: ${name}`);
      await sleep(100);
    }
  };
  /** The same, and opens the list from the sidebar first. */
  const pick = async (letter, name) => {
    await click('.workspace-sidebar button', letter);
    await pickOpen(name);
  };
  /**
   * Keeps the arguments from the web view of a server, which would share the
   * port and the record. The list of the app needs them to open, and no longer
   * opens after this.
   */
  const keepFromServers = () => {
    if (hasPolicy) policy('delete');
  };
  return {
    child,
    keepFromServers,
    inWindow,
    pick,
    pickOpen,
    send,
    evaluate,
    until,
    find,
    click,
    type,
    press,
    picture,
    problems,
    kill,
    close,
  };
};
