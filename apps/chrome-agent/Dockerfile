FROM node:22-alpine AS ext-builder

WORKDIR /app
RUN npm install -g pnpm@12

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY apps/extension/package.json apps/extension/

RUN pnpm install --frozen-lockfile --filter @agent/extension...

COPY packages/shared packages/shared
COPY apps/extension apps/extension

ARG VITE_SERVER_WS_URL=ws://server:4000/ws/extension
ARG VITE_AUTO_DEVICE_TOKEN=
ARG VITE_AUTO_BROWSER_NAME=Inbuilt

ENV VITE_SERVER_WS_URL=${VITE_SERVER_WS_URL}
ENV VITE_AUTO_DEVICE_TOKEN=${VITE_AUTO_DEVICE_TOKEN}
ENV VITE_AUTO_BROWSER_NAME=${VITE_AUTO_BROWSER_NAME}

RUN pnpm --filter @agent/shared build && pnpm --filter @agent/extension build

FROM debian:bookworm-slim AS runner

ENV DEBIAN_FRONTEND=noninteractive
ENV DISPLAY=:99

RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium \
    xvfb \
    fluxbox \
    x11vnc \
    novnc \
    websockify \
    fonts-liberation \
    fonts-noto-color-emoji \
    ca-certificates \
    dbus-x11 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=ext-builder /app/apps/extension/.output/chrome-mv3 /opt/extension
COPY apps/chrome-agent/entrypoint.sh /app/entrypoint.sh
RUN chmod +x /app/entrypoint.sh && mkdir -p /data/chrome-profile

EXPOSE 6080

CMD ["/app/entrypoint.sh"]
