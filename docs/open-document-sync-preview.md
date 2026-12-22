# Test open-document sync

Use this guide to test open-document sync from the standard Web build on `main`. See [Issue #14](https://github.com/hogawish/tsuzunowa/issues/14) for development history.
The regular editor sends changes automatically and supports simultaneous editing.
The browser downloads and subscribes to the bodies of open documents and
automatically trims unused body data from its local cache. Workspace structure
and record metadata still sync in the background. Use the Web and API built
from the same checkout.

## Start a separate test stack

Use Git, Docker and Docker Compose v2. The tested platform is Linux amd64.
The Compose file builds both application images from source and starts
PostgreSQL and Valkey. The `tsuzunowa-sync-preview` project uses its own named
volumes. Start with fresh volumes, synthetic data and separate browser profiles.
Keep any existing environment's data and configuration in its original stack.

```sh
git clone --branch main https://github.com/hogawish/tsuzunowa.git tsuzunowa-sync-preview
cd tsuzunowa-sync-preview
git rev-parse HEAD
export TSUZUNOWA_BUILD_SHA=$(git rev-parse HEAD)
export TSUZUNOWA_BUILD_VERSION=ci-$TSUZUNOWA_BUILD_SHA
docker compose -p tsuzunowa-sync-preview -f hosting/docker/fork-preview.yaml up -d --build --wait
curl -fsS http://localhost:3000/config
```

The configuration response should include `"scopedDocumentSync":true`.
The stack uses loopback ports 4000 (Web) and 3000 (API). If those ports are in use,
run this stack on a test host with both ports available. Open
[the Web app](http://localhost:4000/) and add `http://localhost:3000/config`
when asked for the server. Register test users and invite them into the same
test workspace. Separate browser profiles let both users sign in on one machine.

## What to try

- Open the same page as two users. Type in different paragraphs and check
  that the edits arrive automatically in both sessions. Reload to confirm
  server persistence.
- Disconnect one session, edit an already opened page, and reconnect. Check
  that the other session receives the edit. Close the page and reopen it.
- With a large workspace loading in the background, try opening and typing
  in a page in a small workspace. Record the time to see the page, the time
  to see local keystrokes, and the time to see a colleague's edit separately.

## Earlier test results

The earlier implementation at `e622e1e3` was tested with synthetic corpora of 80,000
and 1,000,000 documents using one API, one PostgreSQL and one Valkey instance.
At 1,000,000 documents all 4,800 updates in the distributed test reached 300
WebSocket subscribers across 10 open documents. Ten clients generated edits.
Two additional Chrome sessions edited through the normal UI. Their WebSocket
trace showed no requests or deliveries for unopened document bodies.

Browser-to-browser visibility sometimes took more than ten seconds under load.
A legacy conflict can also drop one edit when two users independently change
the same paragraph. Use separate paragraphs for the initial coexistence test.
Report the exact commit, browser, user count, workspace size and whether initial
sync was still running when a delay occurred.

Stop the test stack and keep its test data:

```sh
docker compose -p tsuzunowa-sync-preview -f hosting/docker/fork-preview.yaml down
```
