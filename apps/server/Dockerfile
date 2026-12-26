FROM node:26.15.0-alpine3.25@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e AS build

WORKDIR /app

# Copy root workspace files
COPY package.json package-lock.json ./

# Copy scripts
COPY ../../scripts scripts

# Copy all package.json files first
COPY ../../packages/core/package.json packages/core/package.json
COPY ../../packages/crdt/package.json packages/crdt/package.json
COPY ../../packages/notion-migration/package.json packages/notion-migration/package.json
COPY ../../apps/server/package.json apps/server/package.json

# Install dependencies
RUN npm ci --workspace=@colanode/server --include-workspace-root

# Copy source files
COPY ../../packages/core packages/core
COPY ../../packages/crdt packages/crdt
COPY ../../packages/notion-migration packages/notion-migration
COPY ../../apps/server apps/server
COPY ../../tsconfig.base.json ./

# Build packages
ARG TSUZUNOWA_BUILD_VERSION=local
ARG TSUZUNOWA_BUILD_SHA=local
RUN node scripts/stamp-build.mjs && \
    npm run build -w @colanode/core && \
    npm run build -w @colanode/crdt && \
    npm run build -w @colanode/server && \
    npm prune --omit=dev --ignore-scripts && \
    node scripts/licenses/installed.mjs THIRD-PARTY-LICENSES.txt "the Tsuzunowa API container"

FROM node:26.15.0-alpine3.25@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e AS runtime

RUN apk add --no-cache --upgrade \
    busybox=1.38.0-r13 \
    busybox-binsh=1.38.0-r13 \
    ssl_client=1.38.0-r13

WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json /app/package-lock.json /app/THIRD-PARTY-LICENSES.txt ./
COPY LICENSE THIRD-PARTY-NOTICES ./
COPY --from=build /app/apps/server/package.json ./apps/server/package.json
COPY --from=build /app/apps/server/dist ./apps/server/dist
COPY --from=build /app/packages/core ./packages/core
COPY --from=build /app/packages/crdt ./packages/crdt
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-* && \
    rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg && \
    mkdir -p /app/data /app/identity && chown node:node /app/data /app/identity

ENV NODE_ENV=production
USER node

EXPOSE 3000

CMD ["node", "apps/server/dist/index.js"]
