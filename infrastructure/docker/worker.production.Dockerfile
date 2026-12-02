FROM node:24-bookworm-slim AS build
WORKDIR /repo
ENV DATABASE_URL=postgresql://build:build@127.0.0.1:5432/build

RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
RUN npm install --global pnpm@9.12.0

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY packages/booking-core/package.json packages/booking-core/package.json
COPY packages/config/package.json packages/config/package.json
COPY packages/database/package.json packages/database/package.json
COPY packages/queue/package.json packages/queue/package.json
COPY packages/redis/package.json packages/redis/package.json
COPY packages/shared/package.json packages/shared/package.json

RUN pnpm install --frozen-lockfile

COPY apps ./apps
COPY packages ./packages

RUN pnpm --filter "@reservio/worker..." build
RUN pnpm --filter @reservio/database exec prisma generate --schema=prisma/schema.prisma

# Keep the platform-specific Prisma Client generated inside this Linux build stage.
RUN node -e "const fs=require('node:fs');const path=require('node:path');const client=require.resolve('@prisma/client',{paths:[path.resolve('packages/database')]});const generated=require.resolve('.prisma/client',{paths:[client]});fs.cpSync(path.dirname(generated),'/prisma-generated',{recursive:true});"

FROM node:24-bookworm-slim AS prod-deps
WORKDIR /repo
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
RUN npm install --global pnpm@9.12.0

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY packages/booking-core/package.json packages/booking-core/package.json
COPY packages/config/package.json packages/config/package.json
COPY packages/database/package.json packages/database/package.json
COPY packages/queue/package.json packages/queue/package.json
COPY packages/redis/package.json packages/redis/package.json
COPY packages/shared/package.json packages/shared/package.json

RUN pnpm install --prod --filter "@reservio/worker..." --frozen-lockfile

FROM node:24-bookworm-slim AS runtime
WORKDIR /repo
ENV NODE_ENV=production

RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY --from=prod-deps /repo/node_modules ./node_modules
COPY --from=prod-deps /repo/apps ./apps
COPY --from=prod-deps /repo/packages ./packages

COPY --from=build /repo/apps/worker/dist ./apps/worker/dist
COPY --from=build /repo/packages/booking-core/dist ./packages/booking-core/dist
COPY --from=build /repo/packages/config/dist ./packages/config/dist
COPY --from=build /repo/packages/database/dist ./packages/database/dist
COPY --from=build /repo/packages/queue/dist ./packages/queue/dist
COPY --from=build /repo/packages/redis/dist ./packages/redis/dist
COPY --from=build /repo/packages/shared/dist ./packages/shared/dist
COPY --from=build /prisma-generated /tmp/prisma-generated

# Place the Linux-generated engine beside the pnpm-installed @prisma/client package.
RUN node -e "const fs=require('node:fs');const path=require('node:path');const entry=require.resolve('@prisma/client',{paths:[path.resolve('packages/database')]});const target=path.join(path.dirname(path.dirname(path.dirname(entry))),'.prisma','client');fs.mkdirSync(path.dirname(target),{recursive:true});fs.cpSync('/tmp/prisma-generated',target,{recursive:true,force:true});fs.rmSync('/tmp/prisma-generated',{recursive:true,force:true});"

COPY infrastructure/docker/production-entrypoint.sh /usr/local/bin/reservio-entrypoint
RUN chmod 0555 /usr/local/bin/reservio-entrypoint

USER node
ENTRYPOINT ["/usr/local/bin/reservio-entrypoint"]
CMD ["node", "apps/worker/dist/worker.js"]
