# Moving pages from a library to a shared workspace

A library is on one device and its page has no way to reach a server. The page
of a server is in the same window of the desktop app, but in a web view and
browser process of its own. Neither can call the other. To move a page, the
library writes a file into a folder, and the server page is given that file by
the app, brings it to the server and answers. The page stays in the library until that answer says that all of it
arrived. Then it goes to the trash of the library.

Everything for one move is in `<data folder>/moves/<id>/`. The id is new for
each move and has only the letters `a-z` and digits.

| File            | Written by  | Holds                                                  |
| --------------- | ----------- | ------------------------------------------------------ |
| `pages.zip`     | library     | a [Tsuzunowa file](tsuzunowa-transfer.md), as it is    |
| `move.json`     | library     | what is moved, and the size and SHA-256 of `pages.zip` |
| `target.json`   | server side | the origin of the server that a person picked          |
| `progress.json` | server side | what it needs to go on after it was closed             |
| `result.json`   | either side | how it ended                                           |

`move.json` is written last, and a folder without it does not count.
`result.json` is moved into place only when there is none, so that a page
cannot both arrive and be taken back. The one that comes second reads what is
there and follows it.

```json
{
  "format": "tsuzunowa-move",
  "version": 1,
  "id": "…",
  "libraryId": "…",
  "userId": "…",
  "nodeId": "…",
  "name": "Plan",
  "createdAt": "2027-01-05T01:23:45.678Z",
  "file": { "size": 12345, "sha256": "…" }
}
```

`userId` is the owner of the library. Where a value names that person, it is
the person who moves the page.

```json
{
  "format": "tsuzunowa-move-result",
  "version": 1,
  "id": "…",
  "result": "received",
  "at": "2027-01-05T01:25:00.000Z",
  "sha256": "…",
  "origin": "https://…",
  "workspaceId": "…",
  "nodes": { "<id in the library>": "<id on the server>" }
}
```

`nodes` names every page, folder, database and row. A cancelled move has only
`format`, `version`, `id`, `result` (`"cancelled"`) and `at`. When the
server could not take it, there is a `reason`: `"outdated"` or `"on-demand"`.

## Whether a server takes pages

Not every server does. Its web app can be older than this, and one that is
built to show pages without keeping them on the device
(`VITE_WORKSPACE_READ_MODE=on-demand`) cannot check what arrived. A page must
not become read-only for nothing then, so the server side keeps for each server
in `servers.json` what it saw, as `receives`:

| Value         | When                                                  |
| ------------- | ----------------------------------------------------- |
| not there     | nobody was signed in to it yet, or it was updated     |
| `"yes"`       | a workspace was open and called `setReceiving(true)`  |
| `"on-demand"` | a workspace was open and called `setReceiving(false)` |
| `"outdated"`  | the page did not ask for `list` within 10 seconds     |

The web app calls `list` as the first thing it does, before anybody signs in.
The library asks for a server with `"yes"` before it changes anything, and
otherwise says what is missing. When a server turns out not to take pages after
one was handed over, the server side cancels it with the reason, and the library
gives the page back and shows it. It never does that once there is a
`progress.json`.

## What the library does

- While a page is on its way it can be read and not changed, and neither can
  anything inside it. The database refuses it, whichever way a change comes.
- It looks for an answer every few seconds, and when it is opened.
- Received: the page goes to the trash, and links to it from pages that stay
  lead to the server. Relations to a moved row are not rewritten. When the
  answer is about another file, or does not name everything, the page is kept
  and a person is told.
- Cancelled: the page can be changed again. The folder is removed, unless there
  is a `progress.json`. Then the server side still has to remove from the server
  what it wrote, and removes the folder after that. The library opens it for
  that when the move was cancelled there.
- When the folder is gone, the page can be changed again. This is what happens
  when a copy of the library is restored on another device.
- When an earlier copy of the library is restored that knows nothing of a move,
  the move is cancelled.

## What the server side does

- The library names the move to the app. With one server in its list it takes
  that one, and with several it asks. Then it writes `target.json`, once. For a
  cancelled move it opens the server where something is left to remove.
- The page of that server gets `window.tsuzunowaMoves`. No other page does, and
  it reaches no move to another server. In a browser it is not there.

```ts
type Moves = {
  /** Not finished yet, or cancelled with something left to remove. */
  list(): Promise<{ id: string; name: string; size: number; sha256: string }[]>;
  /** Calls when another one comes. The answer stops that. */
  onArrive(call: () => void): () => void;
  /** Part of pages.zip, up to 8 MB. */
  readFile(id: string, offset: number, length: number): Promise<ArrayBuffer>;
  readProgress(id: string): Promise<string | null>;
  /** Up to 16 MB. Fails once the move has ended. */
  writeProgress(id: string, text: string): Promise<void>;
  /** Also when the folder is gone. */
  isCancelled(id: string): Promise<boolean>;
  /** Answers how it ended, which may be that it was cancelled before. */
  finish(
    id: string,
    received: {
      sha256: string;
      workspaceId: string;
      nodes: Record<string, string>;
    }
  ): Promise<'received' | 'cancelled'>;
  cancel(id: string): Promise<'received' | 'cancelled'>;
  /** After a cancelled one was removed from the server. Deletes the folder. */
  clean(id: string): Promise<void>;
  /** Whether pages can be moved to this server. */
  setReceiving(receiving: boolean): Promise<void>;
};
```

- `progress.json` has to be there before anything is written to the server. The
  library deletes the folder of a cancelled move without one.

## Moving a whole library

An administrator of the server approves this first, so it starts long before
the file is written. Until then nothing in the library is held. It uses the same
folder, with three more files:

| File             | Written by  | When                                                       |
| ---------------- | ----------- | ---------------------------------------------------------- |
| `workspace.json` | library     | a person asks for the move, and again whenever they do     |
| `start.json`     | server side | a person starts it on the page of the server               |
| `opened.json`    | server side | the new workspace is open, after `result.json` was written |

```json
{
  "format": "tsuzunowa-move-workspace",
  "version": 1,
  "id": "…",
  "source": "<id of the library>",
  "name": "Notes",
  "nodes": 407,
  "files": 46,
  "fileBytes": 19922944,
  "createdAt": "2027-01-05T01:23:45.678Z"
}
```

1. The library writes `workspace.json`. A library has one such move at a time,
   and asks for the same one again until it was started. The approval belongs to
   `source`: it holds for the next move when this one is cancelled.
2. The page of the server writes `progress.json` and calls `prepare`, which
   writes `start.json`.
3. The library makes everything in it read-only, new spaces included, and writes
   `pages.zip` and `move.json`, with `"kind": "workspace"` and the id of the
   library as `nodeId`. When it was closed before `move.json` was there, it can
   be changed again and writes the file anew.
4. From there on it goes as for a page. `nodes` in `result.json` names the
   spaces as well.
5. Received: the library is closed and goes to the trash of the first screen for
   30 days. The folder stays until `opened.json` is there, or the server side
   could not lead a person to the new workspace after it was closed in between.
   A library that is taken out of the trash is a separate one. Nothing is
   brought together.

`list` does not name these moves. The page has four more ways to follow them:

```ts
type WorkspaceMoves = {
  listWorkspaces(): Promise<
    {
      id: string;
      source: string;
      name: string;
      nodes: number;
      files: number;
      fileBytes: number;
      state: 'asking' | 'preparing' | 'ready' | 'received' | 'cancelled';
      /** Once it is ready. */
      file: { size: number; sha256: string } | null;
    }[]
  >;
  /** The library may write the file. Needs a progress.json. */
  prepare(id: string): Promise<void>;
  /** The new workspace is open. */
  opened(id: string): Promise<void>;
  /** The second one says whether it takes whole libraries too. */
  setReceiving(receiving: boolean, workspaces?: boolean): Promise<void>;
};
```
