FROM node:22-alpine AS build
WORKDIR /app
# pnpm at the version pinned by "packageManager" in package.json.
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build && pnpm prune --prod

FROM node:22-alpine
# The service refuses to start in production on the development key: pass API_KEYS at run time.
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER node
EXPOSE 3003
# node is the main process, so SIGTERM from `docker stop` reaches the shutdown handler directly.
CMD ["node", "--enable-source-maps", "--import", "./dist/observability/instrumentation.js", "dist/index.js"]
