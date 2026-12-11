# Push gateway image. Build from the repository root:
#   docker build -f packages/push/deploy/Dockerfile -t nexting-agent-push .
FROM node:24-bookworm-slim AS build
WORKDIR /app/push
COPY packages/push/package.json packages/push/package-lock.json packages/push/tsconfig.json ./
RUN npm ci
COPY packages/push/src/ src/
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim
RUN install -d -m 700 -o node -g node /data
WORKDIR /app/push
COPY --from=build /app/push/dist/ dist/
COPY --from=build /app/push/node_modules/ node_modules/
COPY --from=build /app/push/package.json package.json
USER node
ENV NEXTING_PUSH_PORT=8080
EXPOSE 8080
CMD ["node", "dist/main.js"]
