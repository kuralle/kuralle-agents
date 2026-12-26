# Build from the repository root:
#   docker build -f apps/examples/lending-agents/Dockerfile -t lending-agents .
FROM oven/bun:1.3.9 AS build
WORKDIR /repo
COPY . .
RUN bun install --frozen-lockfile --filter @kuralle-examples/lending-agents
RUN for package in core fs deployment postgres-store; do (cd packages/$package && bun run build) || exit 1; done
RUN cd apps/examples/lending-agents && bun run build

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
RUN echo '{"type":"module"}' > package.json
COPY --from=build /repo/apps/examples/lending-agents/dist ./dist
USER node
EXPOSE 8080
CMD ["node", "dist/main.js"]
