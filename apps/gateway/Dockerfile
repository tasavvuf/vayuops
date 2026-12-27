# Build from the repo root: docker build -f apps/gateway/Dockerfile .
FROM node:24-slim

WORKDIR /repo
RUN corepack enable

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY apps/web/package.json apps/web/
COPY apps/gateway/package.json apps/gateway/
COPY packages/shared-types/package.json packages/shared-types/
RUN pnpm install --frozen-lockfile

COPY apps/gateway apps/gateway
COPY packages/shared-types packages/shared-types
RUN pnpm --filter @vayuops/gateway build

ENV NODE_ENV=production
EXPOSE 8080

CMD ["node", "apps/gateway/dist/index.js"]
