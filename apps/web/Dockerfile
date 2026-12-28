FROM node:26.15.0-alpine3.25@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e AS build

WORKDIR /app

# Copy root workspace files
COPY package.json package-lock.json ./

# Copy scripts
COPY ../../scripts scripts

# Copy assets
COPY ../../assets assets

# Copy all package.json files first
COPY ../../packages/core/package.json packages/core/package.json
COPY ../../packages/crdt/package.json packages/crdt/package.json
COPY ../../packages/client/package.json packages/client/package.json
COPY ../../packages/notion-migration/package.json packages/notion-migration/package.json
COPY ../../packages/ui/package.json packages/ui/package.json
COPY ../../apps/web/package.json apps/web/package.json

# Install dependencies
RUN npm ci --workspace=@colanode/web --include-workspace-root

# Copy source files
COPY ../../packages/core packages/core
COPY ../../packages/crdt packages/crdt
COPY ../../packages/client packages/client
COPY ../../packages/notion-migration packages/notion-migration
COPY ../../packages/ui packages/ui
COPY ../../apps/web apps/web
COPY ../../tsconfig.base.json ./
COPY THIRD-PARTY-NOTICES ./

# Build packages
ARG VITE_WORKSPACE_READ_MODE
ARG TSUZUNOWA_BUILD_VERSION=local
ARG TSUZUNOWA_BUILD_SHA=local
RUN node scripts/stamp-build.mjs && \
    npm run build -w @colanode/core && \
    npm run build -w @colanode/crdt && \
    npm run build -w @colanode/client && \
    npm run build -w @colanode/ui && \
    npm run build -w @colanode/web && \
    npm prune --production


# The released Caddy was built with versions of Go and of two dependencies that
# have known vulnerabilities. This builds the same Caddy release with the fixed
# ones, which go.mod and go.sum pin. Once a newer official image passes
# hosting/docker/scan-gate.mjs, remove this stage and apps/web/caddy-build.
FROM golang:1.27.5-alpine@sha256:8a75a689dd0c842764e6df05ff6d8a06fd2c2824f3668352f747bef28e6b39fa AS caddy

WORKDIR /build
COPY apps/web/caddy-build ./
# A download that breaks off is tried once more; go.sum still checks each one.
RUN go mod download || go mod download
RUN go mod vendor && \
    CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o /out/caddy . && \
    mkdir -p /out/licenses && \
    cp "$(go env GOROOT)/LICENSE" /out/licenses/Go-LICENSE && \
    cd vendor && \
    find . -type f \( -iname 'LICENSE*' -o -iname 'LICENCE*' -o -iname 'NOTICE*' -o -iname 'COPYING*' \) > /tmp/licenses && \
    tar -cf - -T /tmp/licenses | tar -xf - -C /out/licenses


FROM caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0

RUN apk add --no-cache --upgrade \
    busybox=1.37.0-r35 \
    busybox-binsh=1.37.0-r35 \
    libcrypto3=3.5.10-r0 \
    libssl3=3.5.10-r0 \
    ssl_client=1.37.0-r35 \
    zlib=1.4-r0

COPY --from=caddy /out/caddy /usr/bin/caddy
COPY --from=caddy /out/licenses /usr/share/licenses/caddy
COPY --from=build /app/apps/web/dist /srv
COPY LICENSE /srv/license.txt
COPY THIRD-PARTY-NOTICES /srv/third-party-notices.txt
COPY apps/web/caddy /etc/caddy

USER 1000:1000
EXPOSE 8080 8443

# Serves the files only. For the built-in gateway, run gateway.Caddyfile.
CMD ["caddy", "run", "--config", "/etc/caddy/Caddyfile"]
