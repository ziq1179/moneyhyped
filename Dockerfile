# Long-lived upload worker (not for Vercel).
# Build:  docker build -t upload-worker .
# Run:    docker run --rm --env-file .env upload-worker
FROM node:22-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY lib ./lib
COPY workers ./workers
COPY scripts ./scripts

USER node
CMD ["node", "scripts/worker.js"]
