FROM node:24.24.0-bookworm-slim AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --include=dev

COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:24.24.0-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production \
    PORT=8765 \
    TRACKER_DB=/data/tracker.sqlite

COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist/src ./dist/src
COPY --from=build /app/dist/web ./dist/web
COPY --from=build /app/skills ./skills

RUN install -d -m 0700 -o node -g node /data \
    && printf '%s\n' '#!/bin/sh' 'exec node /app/dist/src/cli.js "$@"' > /usr/local/bin/trackerctl \
    && chmod 0755 /usr/local/bin/trackerctl

USER node
EXPOSE 8765
VOLUME ["/data"]
HEALTHCHECK --interval=5s --timeout=3s --start-period=10s --retries=6 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.PORT + '/health/ready').then(r => { if (r.status !== 200) process.exitCode = 1; }).catch(() => { process.exitCode = 1; });"]
CMD ["node", "dist/src/server.js"]
