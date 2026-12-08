# Node.js 26 preview

Tsuzunowa plans to move the Web build and API runtime to Node.js 26 LTS.
This preview builds the Web and API images from source for local evaluation
with fresh test data. The published `v0.2.0-alpha.3` images use Node.js 22.
This guide covers Docker on `linux/amd64`. Desktop packaging is still being
verified.

## 1. Build the preview images

Install Git, Docker, and Docker Compose v2. Check out the tested source commit:

```sh
git clone --branch feature/node-26-lts https://github.com/hogawish/tsuzunowa.git tsuzunowa-node26-preview
cd tsuzunowa-node26-preview
git switch --detach 94696dde3492b5ad40cc2970c7b99660137899bf

docker build --platform linux/amd64 -f apps/server/Dockerfile -t tsuzunowa-server:node26-preview .
docker build --platform linux/amd64 -f apps/web/Dockerfile -t tsuzunowa-web:node26-preview .
```

Save these settings as `.env.node26-preview` in that checkout:

```dotenv
TSUZUNOWA_SERVER_IMAGE=tsuzunowa-server:node26-preview
TSUZUNOWA_WEB_IMAGE=tsuzunowa-web:node26-preview
```

## 2. Start a separate test stack

The preview uses loopback ports **3000** (API) and **4000** (Web). If your
existing installation uses those ports, stop it using its own Compose file,
environment settings, and project name. Its data will be available when you
restart it. Use a fresh browser profile or a private window for the preview.

Check that the rendered image list contains both local tags above. If it
shows the published GHCR Web or API images, check the env file and any
overrides already exported in your shell.

```sh
docker compose --env-file .env.node26-preview -p tsuzunowa-node26-preview -f hosting/docker/release.yaml config --images
docker compose --env-file .env.node26-preview -p tsuzunowa-node26-preview -f hosting/docker/release.yaml pull postgres valkey
docker compose --env-file .env.node26-preview -p tsuzunowa-node26-preview -f hosting/docker/release.yaml up -d --wait --pull never
docker compose --env-file .env.node26-preview -p tsuzunowa-node26-preview -f hosting/docker/release.yaml exec -T server node --version
```

The last command should print `v26.14.0`. Open [the Web app](http://localhost:4000/),
add `http://localhost:3000/config` as the server, and create a test account and
workspace. Try editing a page in two sessions and uploading and downloading a
test attachment. Reports are welcome in [GitHub Issues](https://github.com/hogawish/tsuzunowa/issues).
Include the commit and the output of the version check.

To stop the preview and keep its test data:

```sh
docker compose --env-file .env.node26-preview -p tsuzunowa-node26-preview -f hosting/docker/release.yaml down
```
