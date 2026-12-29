# Organization administration trial

This historical trial is pinned to commit `5db57dcbcb3df83a79854f124e645ae26c177957`. For current use, start with the latest published release.

This trial covers controlled Workspace and Space creation, personal Workspace
limits, and turning chat off and back on. Use a separate test stack and test
accounts. The commands below build matching Web and API images from the same
Git revision on Linux amd64.

## Build and start the trial

Install Git, Docker, and Docker Compose v2.24.4 or later. Run the commands in a
POSIX shell:

```sh
git clone --branch main https://github.com/hogawish/tsuzunowa.git tsuzunowa-org-trial
cd tsuzunowa-org-trial
git checkout --detach 5db57dcbcb3df83a79854f124e645ae26c177957
revision=$(git rev-parse --short=12 HEAD)
git rev-parse HEAD

export TSUZUNOWA_SERVER_IMAGE="tsuzunowa-server:org-trial-$revision"
export TSUZUNOWA_WEB_IMAGE="tsuzunowa-web:org-trial-$revision"
docker build --platform linux/amd64 -f apps/server/Dockerfile -t "$TSUZUNOWA_SERVER_IMAGE" .
docker build --platform linux/amd64 -f apps/web/Dockerfile -t "$TSUZUNOWA_WEB_IMAGE" .
```

Create a local file called `org-trial.override.yaml` in the checkout. Keep
ports 19350 and 19450 free or pick two other unused loopback ports and use them
throughout. Keep the trial configuration out of Git.

```yaml
services:
  server:
    ports: !override ['127.0.0.1:19350:3000']
    environment:
      CONFIG: /app/org-trial.json
    volumes:
      - ./org-trial.json:/app/org-trial.json:ro
  web:
    ports: !override ['127.0.0.1:19450:8080']
```

Create `org-trial.json` containing `{}` to start with the default policies.
The Compose file supplies the trial PostgreSQL and Valkey connections.

```sh
org_trial() {
  docker compose --project-directory "$PWD" -p tsuzunowa-org-trial \
    -f hosting/docker/release.yaml -f org-trial.override.yaml "$@"
}

org_trial config --images
org_trial pull postgres valkey
org_trial up -d --wait --pull never
```

If Docker has exhausted its default address pools, add a `networks.default.ipam.config`
subnet to the trial override. Choose a subnet that does not overlap Docker,
host, or VPN routes, then run `org_trial up` again.

Check that `config --images` shows both local tags you built. Use separate
browser profiles for the operator and the regular users. Open
`http://localhost:19450/` and add `http://localhost:19350/config` as the
server. Register a test operator and a regular member. Create a team
Workspace, invite that member, and prepare a page, attachment, and chat with
both participants before enabling the policy. Open the chat in both profiles
to test what happens to already cached history.

## Enable the policies

While signed in as the operator, find `account.id` in the response to
`POST /client/v1/accounts/sync` in the browser's Network panel. Use the
account ID ending in `ac`. Replace the placeholder below with that ID and
save the updated `org-trial.json`.

```json
{
  "administration": {
    "operatorAccountIds": ["<operator account.id>"]
  },
  "workspace": {
    "creation": "managed",
    "spaceCreation": "admins",
    "personal": {
      "maxPerAccount": 1,
      "invitations": false,
      "maxFileSize": "1048576",
      "maxStorageBytes": "2097152"
    }
  },
  "chat": { "enabled": false }
}
```

```sh
org_trial up -d --wait --pull never --no-deps --force-recreate server
```

Reload both profiles after the API is healthy. If you want to exercise the
Workspace-specific Space restriction, set `workspace.spaceCreation` to
`"members"` and recreate the API again. In the target Workspace, set
**Workspace settings → General → Space creation** to administrators only.
The Workspace rule can tighten the API's policy.

Run this trial with the matching Web app first. If your trial needs Bridge or
MCP, use a build verified to recheck the server's `cached-node-access` for
cached pages and attachments and to recognize the chat policy. Keep older
integrations disconnected from this trial while chat is off. Previously
downloaded files remain with their recipients. See the
[server configuration reference](../apps/server/README.md#turn-off-chat)
for compatibility details.

## What to verify

| Area                      | Test in the trial                                                                                                                                                                                                                                                                     | Expected result                                                                                                                                                                                                                                  |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Team Workspace creation   | In the regular profile, attempt creation. In the operator profile, open **Server administration → Accounts → Workspace creation access**, find the registered member by email, and grant creation. Create a team Workspace as the member, revoke the grant, then attempt a second creation. | The first and last attempts are refused. The grant list and history show the operator and both changes. The member keeps access to their existing Workspaces and cannot open the operator controls.                                              |
| Space creation            | As a Member and then as a Workspace admin, try to create a Space. If testing the Workspace-specific policy, open a Member's creation dialog before the admin tightens the rule and submit it afterward.                                                                               | The API enforces the current rule, including for a form already open. Existing Space access and page editing still work.                                                                                                                         |
| Personal Workspace        | Use the personal Workspace provisioned on sign-in, or create one if the account has none. Attempt a second. Try a member invitation, upload a file over 1 MiB, then fill the 2 MiB total with small files and try one more.                                                           | The second personal Workspace and the invitation are refused. Single-file and total-limit failures are distinguishable. Previously uploaded files can still be opened and deleted. After cleanup frees capacity, upload works again.             |
| Chat and ordinary editing | With chat off, use the bookmarked conversation, sidebar, search, and attachment URL from each profile. Edit the test page from both profiles. Set `chat.enabled` back to `true`, recreate the API, and reopen the conversation.                                                       | Chat and its attachments cannot be accessed while disabled. The page continues to sync edits. Chat history returns for users who still have access. If you removed a member while chat was off, that user cannot read the restored conversation. |

For an upgrade rehearsal, use a disposable copy of the database **and**
uploads from the same point in time. Test with the candidate Web and API
together, check existing content and unsent edits, then enable each policy.
Keep the pre-upgrade pair for restoration. To disable a new restriction,
change the setting on the same candidate API. An older API build does not
enforce these policies.

Report the tested Git revision, which check failed, and the steps to
reproduce using test data. To stop the trial and keep its data:

```sh
org_trial down
```
