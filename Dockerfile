FROM node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends chromium chromium-sandbox ffmpeg \
    && rm -rf /var/lib/apt/lists/*
ENV NAUCTO_CHROMIUM=/usr/bin/chromium
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
# The token reads @naucto/engine from GitHub Packages for this step only, never in a layer.
RUN --mount=type=secret,id=npm_token,required=true \
    NODE_AUTH_TOKEN=$(cat /run/secrets/npm_token) npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
ENV HOST=0.0.0.0
ENV PORT=3100
USER node
EXPOSE 3100
# Let Node handle SIGTERM directly and drain active requests during a redeploy.
CMD ["node", "--import", "tsx", "src/server.ts"]
