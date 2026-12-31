# Moving pages from a library to a shared workspace

A library is on one device and its app has no way to reach a server. Another
app opens the workspace of a server. To move a page, the first writes a file
into a folder both can read, and the second brings it to the server and
answers. The page stays in the library until that answer says that all of it
arrived. Then it goes to the trash of the library.

Everything for one move is in `<data folder>/moves/<id>/`. The id is new for
each move and has only the letters `a-z` and digits.

| File            | Written by | Holds                                                  |
| --------------- | ---------- | ------------------------------------------------------ |
| `pages.zip`     | library    | a [Tsuzunowa file](tsuzunowa-transfer.md), as it is    |
| `move.json`     | library    | what is moved, and the size and SHA-256 of `pages.zip` |
| `target.json`   | server app | the origin of the server that a person picked          |
| `progress.json` | server app | what it needs to go on after it was closed             |
| `result.json`   | either app | how it ended                                           |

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
not become read-only for nothing then, so the server app keeps for each server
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
one was handed over, the server app cancels it with the reason, and the library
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
  is a `progress.json`. Then the other app still has to remove from the server
  what it wrote, and removes the folder after that. The library opens it for
  that when the move was cancelled there.
- When the folder is gone, the page can be changed again. This is what happens
  when a copy of the library is restored on another device.
- When an earlier copy of the library is restored that knows nothing of a move,
  the move is cancelled.

## What the server app does

- It is told which move by `--move <id>`. With one server in its list it takes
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
