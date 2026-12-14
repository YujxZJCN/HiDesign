FROM node:22-alpine AS base
WORKDIR /app

FROM base AS deps
COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/package.json
COPY packages/shared/package.json packages/shared/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/agent-core/package.json packages/agent-core/package.json
COPY packages/open-design-kit/package.json packages/open-design-kit/package.json
RUN npm ci

FROM base AS builder
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build && \
    rm -rf apps/web/.next/cache && \
    npm prune --omit=dev && \
    npm cache clean --force

FROM base AS runner
RUN apk add --no-cache \
      chromium \
      font-noto-cjk \
      font-noto-emoji \
      freetype \
      harfbuzz \
      ca-certificates \
      ttf-freefont && \
    mkdir -p /app/.hidesign-data && \
    chown -R node:node /app/.hidesign-data

ENV NODE_ENV=production \
    HOSTNAME=0.0.0.0 \
    PORT=3000 \
    NODE_OPTIONS="--no-experimental-webstorage" \
    HIDESIGN_BROWSER_PATH=/usr/bin/chromium-browser \
    HIDESIGN_BROWSER_NO_SANDBOX=1 \
    CHROMIUM_PATH=/usr/bin/chromium-browser \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium-browser \
    PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true

COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --chown=node:node --from=builder /app/apps/web ./apps/web
COPY --from=builder /app/packages ./packages
COPY --from=builder /app/assets ./assets
COPY --from=builder /app/scripts ./scripts

RUN mkdir -p /app/apps/web/.next/cache && \
    chown -R node:node /app/apps/web/.next/cache /app/.hidesign-data

USER node
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "scripts/docker-start.mjs"]
