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

/** A debug build puts its windows beside the screen, where they would rest. */
export const awake =
  '--disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-background-timer-throttling';

export const startApp = async (
  folder,
  { args = '', port = 9333, start = [] } = {}
) => {
  const debug = join(home, 'src-tauri/target/debug/tsuzunowa.exe');
  const more = `--remote-debugging-port=${port} ${awake} ${args}`;
  // The runners of GitHub work as an administrator, and WebView2 then takes
  // such arguments from a policy of the machine only.
  if (program && process.env.GITHUB_ACTIONS === 'true') {
    const key =
      'HKLM\\Software\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments';
    const value = ['/v', basename(program), '/t', 'REG_SZ', '/d', more];
    execFileSync('reg', ['add', key, ...value, '/f'], { windowsHide: true });
  }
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
    address = pages.find(({ type }) => type === 'page')?.webSocketDebuggerUrl;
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
    if (exceptionDetails)
      throw new Error(exceptionDetails.exception?.description);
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
    const { data } = await send('Page.captureScreenshot');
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
  return {
    child,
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
