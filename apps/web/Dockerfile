FROM node:22-alpine AS builder

WORKDIR /app
RUN npm install -g pnpm@12

ARG NEXT_PUBLIC_API_URL=https://backendextension.marspanel.app
ARG NEXT_PUBLIC_WS_URL=wss://backendextension.marspanel.app
ARG NEXT_PUBLIC_INBUILT_VNC_URL=https://vncextension.marspanel.app
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL
ENV NEXT_PUBLIC_WS_URL=$NEXT_PUBLIC_WS_URL
ENV NEXT_PUBLIC_INBUILT_VNC_URL=$NEXT_PUBLIC_INBUILT_VNC_URL

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY apps/extension/package.json apps/extension/

RUN pnpm install --frozen-lockfile --filter @agent/web...

COPY packages/shared packages/shared
COPY apps/web apps/web

RUN pnpm --filter @agent/shared build && pnpm --filter @agent/web build

FROM node:22-alpine AS runner

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
ENV HOSTNAME=0.0.0.0

COPY --from=builder /app/apps/web/.next/standalone ./
COPY --from=builder /app/apps/web/.next/static ./apps/web/.next/static

EXPOSE 3000

CMD ["node", "apps/web/server.js"]
