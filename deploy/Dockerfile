FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json ./
COPY .github/export/EXPORT.json .github/export/EXPORT.json
COPY packages/harness/ packages/harness/
COPY packages/bridge/ packages/bridge/
COPY packages/relay/ packages/relay/
COPY apps/web/ apps/web/
COPY packages/push/ packages/push/
RUN npm run deps && npm run build && npm --prefix packages/relay prune --omit=dev

FROM node:24-bookworm-slim
RUN test -x /usr/bin/flock && install -d -m 700 -o node -g node /data
WORKDIR /app
COPY --from=build /app/bridge/desktop-bridge/dist/platform/user-lock.js packages/bridge/desktop-bridge/dist/platform/user-lock.js
COPY --from=build /app/bridge/desktop-bridge/package.json packages/bridge/desktop-bridge/package.json
COPY --from=build /app/relay/dist/ packages/relay/dist/
COPY --from=build /app/relay/package.json packages/relay/package.json
COPY --from=build /app/relay/node_modules/ packages/relay/node_modules/
COPY --from=build /app/web/dist/ apps/web/dist/
COPY deploy/start.mjs deploy/start.mjs
USER node
CMD ["node", "deploy/start.mjs"]
