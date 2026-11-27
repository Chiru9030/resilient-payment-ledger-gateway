FROM node:22-alpine AS builder
WORKDIR /app
COPY package*.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-alpine
RUN apk add --no-cache wget \
    && mkdir -p /app/data \
    && chown -R node:node /app
WORKDIR /app
COPY --from=builder --chown=node:node /app/package*.json ./
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/dist ./dist
COPY --chown=node:node web ./web
ENV PORT=3000 SQLITE_PATH=/app/data/ledger.db SERVICE_ROLE=all
USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD /bin/sh -c 'case "${SERVICE_ROLE:-all}" in webhook-worker|billing-worker) test -f /tmp/gateway-worker-ready ;; *) wget -qO- "http://127.0.0.1:${PORT:-3000}/healthz" ;; esac || exit 1'
CMD ["node", "dist/main.js"]
