# Unified trial

This development preview brings four features together on `feature/unified-trial`.
The trial is available as source to build locally. The published
`v0.2.0-alpha.3` images do not contain these changes.

## What to test

| Feature | Try this |
| --- | --- |
| [Workspace groups](group-permissions.md) | In **Workspace Settings → Groups**, create a group and add test members. Grant it view or edit access to a Space or page. Verify that access combines across grants, that removing membership removes the access it provided, and that a separate grant still works. |
| [Database canvas](DATABASE_CANVAS.md) | Add a **Canvas** view to one database. Move cards, connect two records with a labeled line, reload to check the saved layout, and open an original record from its card. |
| [Content review and publication](CONTENT_REVIEW.md) | Submit the saved version of a text page or a record with basic fields. Approve and publish it to a different Space in the same workspace. Check that the published copy is read-only and later draft edits stay in the draft. Attachments and embedded content are outside this trial. |
| [Bridge settings](BRIDGE_SETTINGS.md) | Open **Settings → App settings → Integrations** to see the setup checklist. The local trial starts with Bridge unconfigured. If you run a separate Bridge for this trial, its configured address enables the administration and API links. |

**The Groups interface is expected to change substantially.** The workspace
Groups screen, and the way group membership and access appear in Space and page
sharing views, are still being evaluated. Navigation, layout, and controls may
look different in later builds. Feedback on where you expected to find a setting
or how you understood a permission is welcome.

## Run it locally

You need Git, Docker with Docker Compose v2, and support for `linux/amd64`
containers. Start with fresh test data. The trial applies database migrations
`00035` and `00036` for groups and content reviews. Keep older versions on
their own volumes.

Clone the development branch and check out the fixed application commit for
this guide. Build both images from that checkout:

```sh
git clone --branch feature/unified-trial https://github.com/hogawish/tsuzunowa.git tsuzunowa-unified-trial
cd tsuzunowa-unified-trial
git switch --detach a60ced2206e5b69de308333314f1c2983107e2c9

docker build --platform linux/amd64 -f apps/server/Dockerfile -t tsuzunowa-server:unified-trial-a60ced22 .
docker build --platform linux/amd64 -f apps/web/Dockerfile -t tsuzunowa-web:unified-trial-a60ced22 .
```

Save these two lines as `.env.unified-trial` in the checkout:

```dotenv
TSUZUNOWA_SERVER_IMAGE=tsuzunowa-server:unified-trial-a60ced22
TSUZUNOWA_WEB_IMAGE=tsuzunowa-web:unified-trial-a60ced22
```

Use a dedicated Compose project so the database, cache, and upload volumes are
separate from an existing deployment. The published alpha sample and this
trial both use host ports `3000` and `4000`, so only one can run on those
ports at a time. If you already have a local stack using them, follow that
stack's usual stop instructions before continuing, or use another machine.

Before starting, check that the image list shows
`tsuzunowa-server:unified-trial-a60ced22` and
`tsuzunowa-web:unified-trial-a60ced22` for the two application images. If
you see the published GHCR application images, check the env file. Variables
already set in your shell take precedence over values in that file.

```sh
docker compose --env-file .env.unified-trial -p tsuzunowa-unified-trial -f hosting/docker/release.yaml config --images
docker compose --env-file .env.unified-trial -p tsuzunowa-unified-trial -f hosting/docker/release.yaml pull postgres valkey
docker compose --env-file .env.unified-trial -p tsuzunowa-unified-trial -f hosting/docker/release.yaml up -d --wait --pull never
```

Open [the local Web app](http://localhost:4000) in a separate browser profile
or a fresh private window, so the saved server and local cache from a previous
run at the same URL stay separate. Under **Add a server**, enter
`http://localhost:3000/config`. Create a test account and workspace, then use
sample pages and records to try the scenarios above. The stack listens on
loopback and is intended for local testing.

To stop the stack and keep its test data, run:

```sh
docker compose --env-file .env.unified-trial -p tsuzunowa-unified-trial -f hosting/docker/release.yaml down
```

When reporting feedback, include the commit you built, the feature and test
role you used, and what you expected to happen.
