FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright \
    DSHBOT_BIND=0.0.0.0 \
    DSHBOT_PORT=8787 \
    DSHBOT_DATA_DIR=/data \
    DSHBOT_NO_SANDBOX=1

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates fonts-noto-cjk fonts-dejavu-core \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

# 浏览器和依赖库由 playwright-core 自己装，保证和驱动版本对齐
RUN node node_modules/playwright-core/cli.js install --with-deps chromium \
 && chmod -R a+rX /opt/ms-playwright

COPY src ./src
COPY public ./public
COPY docker/entrypoint.sh /entrypoint.sh

RUN chmod 755 /entrypoint.sh \
 && useradd --system --uid 10001 --create-home dshbot \
 && mkdir -p /data \
 && chown -R dshbot:dshbot /data

USER dshbot
VOLUME ["/data"]
EXPOSE 8787

ENTRYPOINT ["/entrypoint.sh"]
