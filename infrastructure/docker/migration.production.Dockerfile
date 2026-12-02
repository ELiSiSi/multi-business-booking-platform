FROM node:24-bookworm-slim
WORKDIR /repo
ENV PRISMA_TELEMETRY_DISABLED=1 \
    PRISMA_HIDE_UPDATE_MESSAGE=1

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

# Prisma CLI is a database-package devDependency, so this one-shot image installs
# the database workspace and its dependency closure with development dependencies.
RUN pnpm install --filter "@reservio/database..." --frozen-lockfile
ENV NODE_ENV=production
COPY packages/database/prisma ./packages/database/prisma
RUN DATABASE_URL=postgresql://build:build@127.0.0.1:5432/build pnpm --filter @reservio/database exec prisma generate --schema=prisma/schema.prisma

COPY infrastructure/docker/production-entrypoint.sh /usr/local/bin/reservio-entrypoint
RUN chmod 0555 /usr/local/bin/reservio-entrypoint

USER node
ENTRYPOINT ["/usr/local/bin/reservio-entrypoint"]
WORKDIR /repo/packages/database
CMD ["./node_modules/.bin/prisma", "migrate", "deploy", "--schema=prisma/schema.prisma"]
