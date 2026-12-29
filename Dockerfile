# syntax=docker/dockerfile:1

FROM node:26-alpine AS base

FROM base AS prod-deps
RUN npm install -g pnpm
WORKDIR /docker-utilities
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/logger/package.json packages/logger/package.json
COPY apps/vultr-ddns/package.json apps/vultr-ddns/package.json
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm config set store-dir /pnpm/store && \
    pnpm --filter "./apps/vultr-ddns..." install --prod --prefer-offline --frozen-lockfile

FROM base AS vultr-ddns
WORKDIR /docker-utilities
COPY --from=prod-deps /docker-utilities ./
COPY packages/logger/src ./packages/logger/src
COPY apps/vultr-ddns/src ./apps/vultr-ddns/src
WORKDIR /docker-utilities/apps/vultr-ddns
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD ["node", "src/healthcheck.ts"]
CMD ["node", "."]

