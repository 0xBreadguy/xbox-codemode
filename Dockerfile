FROM node:22-slim AS builder

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"

RUN corepack enable && corepack prepare pnpm@12.26.0 --activate

WORKDIR /build

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/spec/package.json packages/spec/package.json
COPY packages/core/package.json packages/core/package.json
COPY packages/providers/package.json packages/providers/package.json
COPY packages/sandbox-quickjs/package.json packages/sandbox-quickjs/package.json
COPY packages/cli/package.json packages/cli/package.json
COPY worker/package.json worker/package.json

RUN pnpm install --frozen-lockfile

COPY packages ./packages

RUN pnpm run build \
  && pnpm --filter xbox-codemode deploy --prod --legacy /prod

FROM node:22-slim AS runtime

WORKDIR /app

COPY --from=builder --chown=node:node /prod /app

USER node

ENV NODE_ENV=production

ENTRYPOINT ["node", "/app/dist/cli.js"]
