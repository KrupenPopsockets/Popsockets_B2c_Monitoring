# SFCC production order monitor: runs the checks every 5 minutes.
# Build and run with docker compose (see README "Run with Docker").
FROM node:24-bookworm-slim

WORKDIR /app

# Dependencies first, so code changes don't reinstall them. No browsers are needed:
# the checks only call the SCAPI API.
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund && npm cache clean --force

COPY tsconfig.json playwright.config.ts ./
COPY src ./src
COPY tests ./tests
COPY scripts ./scripts
COPY config ./config

# state/ (open alerts, heartbeat) and reports/ are mounted as volumes; the node user must own them.
# /app itself too: Playwright deletes and recreates test-results/ on every run.
RUN mkdir -p state reports test-results && chown node:node /app && chown -R node:node state reports test-results
USER node

ENV MONITOR_INTERVAL_MINUTES=5

# Healthy while a run finished in the last 3 intervals.
HEALTHCHECK --interval=1m --timeout=10s --start-period=10m --retries=3 \
  CMD node -e "const h=require('/app/state/heartbeat.json');process.exit(Date.now()-Date.parse(h.lastRunAt)<3*h.intervalMin*60000?0:1)"

CMD ["node", "--import", "tsx", "scripts/scheduler.ts"]
