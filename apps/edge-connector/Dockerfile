# Build context: repository root.  docker build -f apps/edge-connector/Dockerfile -t societyos-edge .
# Keep the base image in step with apps/api/Dockerfile (Node 22; the connector needs node:sqlite, Node >= 22.13).
ARG NODE_IMAGE=node:22.23.4-alpine3.24

FROM ${NODE_IMAGE}
# npm is not used (pnpm comes from corepack); its bundled cross-spawn carries a critical CVE the CI scan rejects.
RUN corepack enable && corepack prepare pnpm@12.15.0 --activate \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
WORKDIR /app
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/edge-connector/package.json apps/edge-connector/
RUN pnpm install --frozen-lockfile --filter @societyos/edge-connector...
COPY apps/edge-connector apps/edge-connector
RUN mkdir -p /data && chown -R node:node /data /app
USER node
ENV EDGE_CONFIG=/data/edge.json
WORKDIR /app/apps/edge-connector
VOLUME ["/data"]
CMD ["node_modules/.bin/tsx", "src/index.ts"]
