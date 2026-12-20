FROM node:24-alpine AS base
WORKDIR /bord
ENV NEXT_TELEMETRY_DISABLED=1

FROM base AS workspace
RUN npm install -g pnpm@10.17.1
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/contracts/package.json packages/contracts/
COPY packages/db/package.json packages/db/
COPY packages/sdk/package.json packages/sdk/
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/

FROM workspace AS server-deps
RUN --mount=type=cache,id=bord-pnpm,target=/store \
    pnpm install --store-dir=/store --frozen-lockfile --prod --filter @bord/api... --filter @bord/worker...

FROM base AS server
ENV NODE_ENV=production
COPY --from=server-deps /bord/ ./
COPY packages/contracts/src packages/contracts/src
COPY --chown=node:node packages/db packages/db
COPY apps/api/src apps/api/src
COPY apps/worker/src apps/worker/src
USER node
CMD ["node", "apps/api/src/main.ts"]

FROM workspace AS build
RUN --mount=type=cache,id=bord-pnpm,target=/store \
    pnpm install --store-dir=/store --frozen-lockfile --filter @bord/web... --filter bord
COPY packages/contracts/src packages/contracts/src
COPY packages/sdk/src packages/sdk/src
COPY apps/web apps/web
ENV BORD_STANDALONE=1
RUN pnpm --filter @bord/web build

FROM base AS web
ENV NODE_ENV=production HOSTNAME=0.0.0.0 PORT=3000
COPY --from=build --chown=node:node /bord/apps/web/.next/standalone ./
COPY --from=build /bord/apps/web/.next/static apps/web/.next/static
COPY --from=build /bord/apps/web/public apps/web/public
USER node
CMD ["node", "apps/web/server.js"]
