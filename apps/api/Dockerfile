# syntax=docker/dockerfile:1.7
# Builder and runtime must share one image so Prisma engines built for its
# libc/OpenSSL match at runtime. Bump the patch tag deliberately.
ARG NODE_IMAGE=node:22.23.4-alpine3.24

FROM ${NODE_IMAGE} AS base
RUN corepack enable && corepack prepare pnpm@12.15.0 --activate
WORKDIR /app

FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
COPY apps/device-simulator/package.json apps/device-simulator/package.json
COPY apps/mobile/package.json apps/mobile/package.json
COPY packages/shared-types/package.json packages/shared-types/package.json
COPY apps/api/prisma apps/api/prisma
RUN pnpm install --frozen-lockfile

FROM deps AS builder
COPY . .
RUN pnpm --filter @societyos/api exec prisma generate \
  && pnpm --filter @societyos/api build

FROM ${NODE_IMAGE} AS runner
RUN apk add --no-cache openssl \
  && addgroup -S -g 10001 societyos \
  && adduser -S -u 10001 -G societyos societyos
WORKDIR /app
ENV NODE_ENV=production

COPY --from=builder --chown=societyos:societyos /app/package.json ./package.json
COPY --from=builder --chown=societyos:societyos /app/node_modules ./node_modules
COPY --from=builder --chown=societyos:societyos /app/apps/api/package.json ./apps/api/package.json
COPY --from=builder --chown=societyos:societyos /app/apps/api/node_modules ./apps/api/node_modules
COPY --from=builder --chown=societyos:societyos /app/apps/api/dist ./apps/api/dist
COPY --from=builder --chown=societyos:societyos /app/apps/api/prisma ./apps/api/prisma

# Reported by /healthz and Swagger. The release workflow passes the tag and commit;
# without them the API falls back to the version in package.json.
ARG APP_VERSION=
ARG APP_GIT_SHA=
ENV APP_VERSION=${APP_VERSION} APP_GIT_SHA=${APP_GIT_SHA}

USER societyos
WORKDIR /app/apps/api
EXPOSE 4000

# Migrations are idempotent and run once per container start before serving.
# They run as the table owner (MIGRATION_DATABASE_URL); the API then serves as
# the app role in DATABASE_URL (docs/RLS.md).
# `exec` makes node PID 1 so SIGTERM reaches Nest's shutdown hooks instead of
# being swallowed by sh (which would force a SIGKILL after the stop timeout).
CMD ["sh", "-c", "node dist/cli/migrate.js && exec node dist/main.js"]
