# Build context: the repository root.
FROM node:26.15.0-alpine@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e AS base
WORKDIR /app
COPY package.json package-lock.json ./

# Build the library (ESM + IIFE) and the demo page.
FROM base AS build
RUN npm ci --engine-strict
COPY tsconfig.json ./
COPY packages ./packages
COPY demo ./demo
COPY src ./src
RUN npm run build:demo

# Runtime: Node runs the TypeScript stand directly (types are stripped), Nginx serves the page.
FROM base AS app
ENV NODE_ENV=production
RUN apk add --no-cache nginx
RUN npm ci --engine-strict --omit=dev && rm -rf /root/.npm
COPY src/server src/server
COPY src/shared src/shared
COPY docker docker
COPY --from=build /app/demo/dist /usr/share/nginx/html
# A config error fails the build, not the deployment. The test runs as root and leaves
# root-owned pid/log files behind, so clean them up before handing the dirs to node.
RUN sed 's/LISTEN_PORT/8080/g' docker/nginx.conf > /tmp/test.conf && nginx -t -c /tmp/test.conf \
 && rm -f /tmp/test.conf /tmp/nginx.pid \
 && mkdir -p /run/nginx && chown -R node:node /var/lib/nginx /var/log/nginx /run/nginx
USER node
EXPOSE 8080
CMD ["node", "docker/start.ts"]
