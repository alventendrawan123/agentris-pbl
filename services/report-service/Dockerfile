# syntax=docker/dockerfile:1
# Build context = root repo (butuh shared/ dan contracts/). Contoh:
#   docker build -f services/report-service/Dockerfile -t agentris-pbl/report-service .

# ---- Stage 1: install dependency produksi saja (tanpa jest/eslint) ----
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY shared/package.json shared/
COPY services/catalog-service/package.json services/catalog-service/
COPY services/sales-service/package.json services/sales-service/
COPY services/report-service/package.json services/report-service/
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force

# ---- Stage 2: image runtime minimal, non-root ----
FROM node:22-alpine AS runtime
ENV NODE_ENV=production \
    PORT=3003 \
    OTEL_SERVICE_NAME=report-service
WORKDIR /app
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node shared ./shared
COPY --chown=node:node contracts ./contracts
COPY --chown=node:node services/report-service ./services/report-service
USER node
EXPOSE 3003
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=5 \
  CMD wget -qO- http://127.0.0.1:3003/health >/dev/null || exit 1
CMD ["node", "--require", "@agentris/shared/tracing", "services/report-service/src/index.js"]
