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

In releases after `v0.2.0-alpha.3`, `release.yaml` publishes only the Web
service. It passes the API on, so port 3000 is closed and the server's address
becomes `http://localhost:4000/config`. See [the built-in gateway](gateway.md).

Browsers remember the server's old address, and changes they have not sent yet
belong to it. To keep both addresses as they were, add the second Compose file
to your usual command:

```sh
docker compose -p <project> -f hosting/docker/release.yaml \
  -f hosting/docker/external-proxy.yaml up -d --wait
```

To move to the gateway instead, first let every browser finish syncing. After
the update, add the server again under its new address and sign in.

### Go back

The gateway changes no data, so the previous Compose file works on the same
volumes. Keep a copy of it, and note the two image versions you run, before you
update. Then use the same project name:

```sh
docker compose -p <project> -f <previous release.yaml> up -d --wait
docker network rm <project>_gateway
```

Set `TSUZUNOWA_WEB_IMAGE` to the previous Web image. An older Web image does not
contain the gateway, and a newer one runs with either file. Keep the server image
as it is: once a newer server has changed the database, an older one needs the
[paired backup](../hosting/backup/README.md) from before the update. The addresses
are the earlier ones again, so let every browser finish syncing first. The `caddy`
volume stays, and the next update uses its certificates again.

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
