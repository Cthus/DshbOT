FROM node:22-bookworm-slim

ARG INSTALL_LOCAL_BROWSER=false

ENV NODE_ENV=production \
    TZ=Asia/Hong_Kong \
    DSHBOT_BIND=0.0.0.0 \
    DSHBOT_PORT=13080 \
    DSHBOT_DATA_DIR=/var/lib/dshbot \
    PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates tzdata \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY cloud/service/package.json cloud/service/package-lock.json ./cloud/service/
RUN cd cloud/service && npm ci --omit=dev

COPY cloud/agent/package.json ./cloud/agent/
RUN cd cloud/agent && npm install --omit=dev

RUN if [ "$INSTALL_LOCAL_BROWSER" = "true" ]; then \
      cd /app/cloud/agent \
      && node node_modules/playwright-core/cli.js install --with-deps chromium \
      && chmod -R a+rX /opt/ms-playwright; \
    fi

COPY cloud/service ./cloud/service
COPY cloud/agent ./cloud/agent
COPY cloud/deploy/verify-cloud.mjs ./cloud/deploy/verify-cloud.mjs

RUN rm -rf cloud/service/test cloud/agent/test cloud/service/scripts \
 && useradd --system --uid 10001 --create-home dshbot \
 && mkdir -p /var/lib/dshbot \
 && chown -R dshbot:dshbot /var/lib/dshbot /app

USER dshbot
VOLUME ["/var/lib/dshbot"]
EXPOSE 13080

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.DSHBOT_PORT || 13080) + '/dshbot-health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "cloud/service/main.js"]
