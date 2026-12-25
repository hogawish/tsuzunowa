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


FROM nginx/nginx-unprivileged:stable-alpine@sha256:637c35e46af7bc0dd3d3bcf7162e004e13ab3b370fde7cd416e2ac410b5a985a

USER 0
RUN apk add --no-cache --upgrade \
    busybox=1.37.0-r35 \
    busybox-binsh=1.37.0-r35 \
    libcrypto3=3.5.10-r0 \
    libssl3=3.5.10-r0 \
    libxml2=2.13.9-r5 \
    ssl_client=1.37.0-r35 \
    zlib=1.4-r0

COPY --from=build /app/apps/web/dist /usr/share/nginx/html
COPY LICENSE /usr/share/nginx/html/license.txt
COPY THIRD-PARTY-NOTICES /usr/share/nginx/html/third-party-notices.txt

RUN cat <<'EOF' > /etc/nginx/conf.d/default.conf
server {
    listen 8080;
    server_name _;
    root /usr/share/nginx/html;
    index index.html;

    location = /index.html {
        add_header Cache-Control "no-store" always;
        # Scripts come from the app itself, and from Google for its sign-in.
        # The local database needs WebAssembly.
        add_header Content-Security-Policy "script-src 'self' 'wasm-unsafe-eval' https://accounts.google.com/gsi/client; object-src 'none'; base-uri 'self'" always;
    }
    location = /service.js {
        add_header Cache-Control "no-cache" always;
        try_files $uri =404;
    }
    location ~ \.txt$ {
        charset utf-8;
    }
    location /assets/ {
        try_files $uri =404;
    }
    location / {
        add_header Cache-Control "no-store" always;
        try_files $uri $uri/ /index.html;
    }
}
EOF

USER 101
EXPOSE 8080

CMD ["nginx", "-g", "daemon off;"]
