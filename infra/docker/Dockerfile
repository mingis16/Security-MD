# syntax=docker/dockerfile:1.7
#
# Production images for the API, the worker and the admin website (SPEC §18 Phase 10, DECISIONS D-112).
# Build from the repository root:
#
#   docker build -f infra/docker/Dockerfile --target api    -t guardops-api .
#   docker build -f infra/docker/Dockerfile --target worker -t guardops-worker .
#   docker build -f infra/docker/Dockerfile --target admin  -t guardops-admin \
#     --build-arg NEXT_PUBLIC_API_URL=https://api.example.com .
#
# The API image also runs the database migrations: `node apps/api/dist/migrate.js`.
# Every image runs as the unprivileged `node` user. No secrets are baked in: all settings come from the
# environment at run time (see .env.production.example), except NEXT_PUBLIC_* which the browser needs.

ARG NODE_VERSION=24

# ── shared base: Node + pnpm (version from package.json "packageManager") ─────────────────────────
FROM node:${NODE_VERSION}-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true NEXT_TELEMETRY_DISABLED=1
RUN corepack enable
WORKDIR /repo

# ── API + worker: install, build, then drop dev dependencies ─────────────────────────────────────
FROM base AS server-build
COPY . .
RUN pnpm install --frozen-lockfile --filter "@guardops/api..." --filter "@guardops/worker..."
RUN pnpm exec turbo run build --filter=@guardops/api --filter=@guardops/worker
# Keep only what runs: production dependencies of the API, the worker and the packages they use.
RUN pnpm install --frozen-lockfile --prod --filter "@guardops/api..." --filter "@guardops/worker..."   && mkdir -p apps/api/node_modules apps/worker/node_modules

FROM base AS server-runtime
ENV NODE_ENV=production
COPY --from=server-build --chown=node:node /repo/package.json /repo/pnpm-workspace.yaml ./
COPY --from=server-build --chown=node:node /repo/node_modules ./node_modules
COPY --from=server-build --chown=node:node /repo/packages/shared/package.json ./packages/shared/package.json
COPY --from=server-build --chown=node:node /repo/packages/shared/dist ./packages/shared/dist
COPY --from=server-build --chown=node:node /repo/packages/db/package.json ./packages/db/package.json
COPY --from=server-build --chown=node:node /repo/packages/db/dist ./packages/db/dist
COPY --from=server-build --chown=node:node /repo/packages/db/migrations ./packages/db/migrations

FROM server-runtime AS api
COPY --from=server-build --chown=node:node /repo/apps/api/package.json ./apps/api/package.json
COPY --from=server-build --chown=node:node /repo/apps/api/dist ./apps/api/dist
COPY --from=server-build --chown=node:node /repo/apps/api/node_modules ./apps/api/node_modules
USER node
WORKDIR /repo/apps/api
EXPOSE 4000
HEALTHCHECK --interval=15s --timeout=5s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.API_PORT||4000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/main.js"]

FROM server-runtime AS worker
# The selfie stamp draws text with the system font (RUNBOOK, Phase 3).
USER root
RUN apt-get update && apt-get install -y --no-install-recommends fonts-dejavu-core \
  && rm -rf /var/lib/apt/lists/*
COPY --from=server-build --chown=node:node /repo/apps/worker/package.json ./apps/worker/package.json
COPY --from=server-build --chown=node:node /repo/apps/worker/dist ./apps/worker/dist
COPY --from=server-build --chown=node:node /repo/apps/worker/node_modules ./apps/worker/node_modules
USER node
WORKDIR /repo/apps/worker
CMD ["node", "dist/main.js"]

# ── admin website: Next.js standalone output ────────────────────────────────────────────────────
FROM base AS admin-build
ARG NEXT_PUBLIC_API_URL=http://localhost:4000
ARG APP_NAME=GuardOps
ENV NEXT_PUBLIC_API_URL=${NEXT_PUBLIC_API_URL} APP_NAME=${APP_NAME}
COPY . .
RUN pnpm install --frozen-lockfile --filter "@guardops/admin..."
RUN pnpm exec turbo run build --filter=@guardops/admin

FROM node:${NODE_VERSION}-slim AS admin
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
WORKDIR /app
COPY --from=admin-build --chown=node:node /repo/apps/admin/.next/standalone ./
COPY --from=admin-build --chown=node:node /repo/apps/admin/.next/static ./apps/admin/.next/static
COPY --from=admin-build --chown=node:node /repo/apps/admin/public ./apps/admin/public
USER node
EXPOSE 3000
CMD ["node", "apps/admin/server.js"]
