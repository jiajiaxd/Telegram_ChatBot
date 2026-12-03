FROM node:22-alpine

WORKDIR /app

COPY server/package.json server/package-lock.json ./
RUN apk add --no-cache python3 make g++ libstdc++ && \
    npm_config_python=/usr/bin/python3 npm ci --omit=dev && \
    npm cache clean --force && \
    apk del python3 make g++

COPY server/ ./server/
COPY functions/ ./functions/
COPY shared/ ./shared/

RUN mkdir -p /app/data

ENV PORT=3000 \
    NODE_ENV=production \
    KV_FILE=/app/data/kv-store.db \
    D1_FILE=/app/data/d1-store.db

EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/healthz || exit 1

CMD ["node", "server/index.js"]
