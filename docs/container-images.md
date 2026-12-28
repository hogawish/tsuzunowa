# Official Tsuzunowa container images

Starting with `v0.2.0-alpha.3`, Tsuzunowa publishes a matched Web/API pair:

- `ghcr.io/hogawish/tsuzunowa-server:v0.2.0-alpha.3`
- `ghcr.io/hogawish/tsuzunowa-web:v0.2.0-alpha.3`

The initial images target **linux/amd64**. Alpha releases use their complete
prerelease tag; they do not move a `latest` or stable-version alias. Use the
same release for both services. Source builds remain available.

## Keep your Compose project name when updating

The Node.js 26 preview Compose file defaults to `tsuzunowa` for new stacks.
The previous default was `colanode-fork-preview`. Your Compose project name
selects the existing database, cache, and uploads volumes.

1. Before replacing the Compose file, run `docker compose ls --all` and identify
   the project for your installation. Back up the database and uploads together
   and keep your current Compose file, env files, and image versions.
2. Pin that exact project name as `-p` or `COMPOSE_PROJECT_NAME` in every
   Compose command and in your automation. In the example below,
   `colanode-fork-preview` is the name from the old default. If you installed
   under a different name, substitute your name and keep your usual overrides.
3. With the target release's Compose file, check the rendered project and
   volumes with `config` before you start anything. Apply that release's
   [release notes](https://github.com/hogawish/tsuzunowa/releases) and verify an existing
   page and attachment after startup.

```sh
docker compose -p colanode-fork-preview -f hosting/docker/release.yaml config
docker compose -p colanode-fork-preview -f hosting/docker/release.yaml pull
docker compose -p colanode-fork-preview -f hosting/docker/release.yaml up -d --wait
```

If you also want to rename an existing installation, stop writes and back up
the database and uploads as a pair. Restore that pair into volumes for the
new project and verify the existing pages and attachments before switching
over. Keep the original project and volumes available for rollback. A project
name change by itself creates a separate stack.

## Update to the built-in gateway

The built-in gateway changes which ports `release.yaml` publishes. Releases whose
`hosting/docker` folder has no `external-proxy.yaml` publish the Web service on
port 4000 and the API on port 3000. From the first release that has it,
`release.yaml` publishes only the Web service, which passes the API on. Port 3000
is then closed, and the server's address becomes `http://localhost:4000/config`.
See [the built-in gateway](gateway.md).

### Keep both addresses

Add the second Compose file to your usual command. Browsers need no change:

```sh
docker compose -p <project> -f hosting/docker/release.yaml \
  -f hosting/docker/external-proxy.yaml up -d --wait
```

### Change the server's address

A browser keeps its account, and the edits it has not sent yet, under the
server's old address. Follow this order:

1. **While the old address still works, wait until all edits have arrived**, in
   every browser. Open the pages edited last. **Sync details**, at the top, must say
   **No queued edits**; it covers only the page that is open. **Uploads** must
   show no unfinished file.
2. **Sign out of the account at the old address**, in every browser, with
   **Logout**. This removes the account's data from the browser. Edits that have
   not arrived are lost.
3. **Update the stack** with `release.yaml` alone, and any settings from
   [the built-in gateway](gateway.md).
4. **Sign in at the new address**, in every browser. Choose **Add a server**, enter the new address,
   and sign in.

If the stack was updated first and a browser still has unsent edits, do not sign
out there. [Go back to the two addresses](#go-back-to-the-two-addresses), let the
edits arrive, and start again from step 1.

### Go back to the two addresses

Going back changes only how the services are reached. **Keep the Web and API images
you run now, and the same project name and volumes.** If people signed in at the
gateway's address, first follow steps 1 and 2 above in every browser.

Remove the `TSUZUNOWA_` settings you added for the gateway, such as
`TSUZUNOWA_HTTP_PORT` and `TSUZUNOWA_BIND_ADDRESS`, because they also apply here.
Restore what you changed in the server's `config.json`, such as `trustedProxies`.
Then use either of these:

- **The current Compose files**, which is the simpler way. Run the command under
  [Keep both addresses](#keep-both-addresses).
- **Your previous Compose file, with the current images.** Its own defaults are the
  older images, so set both:

  ```sh
  export TSUZUNOWA_SERVER_IMAGE=<the API image you run now>
  export TSUZUNOWA_WEB_IMAGE=<the Web image you run now>
  docker compose -p <project> -f <previous release.yaml> up -d --wait
  docker network rm <project>_gateway
  ```

  If you use external storage, use the current Compose files instead. The files
  up to `v0.4.0-alpha.2` do not mount the `identity` volume it needs.

The `caddy` volume stays, and the gateway uses its certificates again next time.

**Do not go back to an older Web image.** A newer Web version updates the database
in each browser that opens a workspace, and an older one may not be able to read
it. The browser then shows **Could not open this workspace**. Its data is kept, and
the workspace opens again with the newer Web image. An older API image has the same
limit: once a newer server has changed the database, it needs the
[paired backup](../hosting/backup/README.md) from before the update.

### Your own Compose file

It keeps working if it runs the Web image without a command:
the image still serves the app's files over HTTP on port 8080. The files are now
in `/srv`, and Caddy replaces Nginx.

## Start without building

These commands start a fresh project. For an existing installation, follow
[the update instructions above](#keep-your-compose-project-name-when-updating).

Download [`release.yaml`](../hosting/docker/release.yaml) from the same release,
or check out the release tag:

```sh
git clone --branch v0.2.0-alpha.3 https://github.com/hogawish/tsuzunowa.git tsuzunowa
cd tsuzunowa
docker compose -p tsuzunowa -f hosting/docker/release.yaml pull
docker compose -p tsuzunowa -f hosting/docker/release.yaml up -d --wait
```

Open http://localhost:4000 and enter http://localhost:3000/config in **Add a
server**. This sample is for local evaluation: it binds only to loopback and
uses example database credentials. Configure credentials, HTTPS, origins,
backups and access controls before exposing a deployment to other people.
Postgres and uploaded files are in named volumes. `down` preserves them;
do not use `down --volumes` on a deployment whose data you want to keep.

For a digest-pinned deployment, set `TSUZUNOWA_SERVER_IMAGE` and
`TSUZUNOWA_WEB_IMAGE` to the corresponding `ghcr.io/...@sha256:...` references
in the release workflow's `images.json` report. These overrides also support
mirroring the two images to another registry. Keep the Web/API pair together.

## What is checked

The release workflow builds the exact commit behind the release tag, verifies
that it is on the repository's `main` history, and runs before any image push:

- API production dependency audit and Trivy OS/library vulnerability reports.
  Publication fails for **fixable HIGH or CRITICAL** findings. The full reports
  retain findings with no available fix; a passing gate does not mean that an
  image has no vulnerabilities.
- A fresh disposable Compose deployment, API configuration/migrations, native
  `sharp` image processing and real storage writes under the non-root user.
- Web root/deep links, approved icon, non-root operation and genuine 404
  responses for missing assets instead of silently returning HTML.
- The built-in gateway over HTTP and HTTPS, the address it reports for a visitor,
  and the arrangement without it.

Both application images run as non-root. The supplied Compose file uses a
read-only application filesystem, a writable uploads volume and `/tmp`, drops
Linux capabilities, and prevents privilege escalation. Base images and the
sample database/cache images are pinned by digest. Build tooling stays out
of the API's final runtime stage.

The Web app's information screen and startup console, and the API's
`/config` response, report the build version and full source commit. Release
builds derive these from the immutable release checkout. For a source build
of a clean checkout, pass both build arguments to each Dockerfile:

```sh
sha=$(git rev-parse HEAD)
docker build -f apps/server/Dockerfile --build-arg TSUZUNOWA_BUILD_VERSION=ci-$sha --build-arg TSUZUNOWA_BUILD_SHA=$sha -t tsuzunowa-server:source .
docker build -f apps/web/Dockerfile --build-arg TSUZUNOWA_BUILD_VERSION=ci-$sha --build-arg TSUZUNOWA_BUILD_SHA=$sha -t tsuzunowa-web:source .
```

Unstamped builds report `local`. An untagged source build reports
`ci-<sha>` and the exact SHA.

Compose source builds read the same two values from the environment, so a
stack started with `--build` carries them only when they are exported first:

```sh
export TSUZUNOWA_BUILD_SHA=$(git rev-parse HEAD)
export TSUZUNOWA_BUILD_VERSION=ci-$TSUZUNOWA_BUILD_SHA
docker compose -p <project> -f hosting/docker/fork-preview.yaml up -d --build
```

Both default to `local`, which keeps an ordinary development build unchanged.
Build a stamped image from a clean checkout: a working tree with uncommitted
changes reports a commit it does not match. Images are cached per build
argument, so a stack built before this stamping keeps reporting `local` until
its images are rebuilt with the values set.

Published images include OCI source/revision/version labels, BuildKit
provenance and SBOM attestations. Inspect them with:

```sh
docker buildx imagetools inspect ghcr.io/hogawish/tsuzunowa-server:v0.2.0-alpha.3
docker buildx imagetools inspect ghcr.io/hogawish/tsuzunowa-web:v0.2.0-alpha.3
```

The [release container workflow](../.github/workflows/container-release.yml)
uploads scan reports, dependency audit and exact published image digests as
the `container-reports-*` artifact. It runs for published releases, including
prereleases. Maintainers can also dispatch a build-only check of `main`, or
publish a specific reviewed release tag. Reruns reuse an existing tag only
when its source/revision/version labels agree; a tag for different source is
never overwritten. New fixes receive a new release tag.

GitHub initially creates new GHCR packages as private. Maintainers must set
both packages to **Public** once in their package settings and verify an
anonymous pull before announcing availability. Repository access inheritance
does not automatically make package visibility public.

## Licenses in the images

Both images carry the Apache 2.0 license, the notices for bundled fonts, icons
and emoji, and a list of the bundled npm packages with their license texts.
The build writes that list and fails if a package has no license text.

|                        | Web                         | API                             |
| ---------------------- | --------------------------- | ------------------------------- |
| License                | `/license.txt`              | `/app/LICENSE`                  |
| Fonts, icons and emoji | `/third-party-notices.txt`  | `/app/THIRD-PARTY-NOTICES`      |
| npm packages           | `/third-party-licenses.txt` | `/app/THIRD-PARTY-LICENSES.txt` |

The Web image also has the licenses of Caddy and the Go packages in it, under
`/usr/share/licenses/caddy`.

The Web paths are URLs. In the app they are under **App information**,
**Third-party notices**.

## Upgrade from the source preview

This packaging release adds no schema or permission migration. Back up the
database **and uploads together** and retain your configured settings before
upgrading. Preserve the same Compose project name so it reuses the same
`postgres`, `valkey` and `uploads` volumes. Do not run source-build and image
Compose deployments simultaneously under different project names and expect
them to share data.

The API now runs as UID/GID **1000:1000**. Fresh named volumes are initialized
with the correct ownership. Existing uploads created by the older root
container must be writable by UID 1000 before starting the new API. Inspect
and fix ownership of the uploads directory/volume you intentionally use;
do not recursively change permissions on unrelated host directories. Keep a
backup and record the original ownership for rollback. A root-owned directory
that is not writable by UID 1000 will fail the storage check rather than
silently saving elsewhere.

The Web image now listens on **8080 inside the container**. The sample retains
the external URL `http://localhost:4000`. Custom Compose/proxy setups must
update their internal port from 80 to 8080.

After upgrading, check an existing page and attachment, then upload and read
back a test file before resuming regular editing. Single-image stateless Web
deployments do not retain every old hashed bundle across upgrades; reload
older open browser tabs after a deployment. Missing assets return 404 and
the app retains its existing startup recovery UI.
