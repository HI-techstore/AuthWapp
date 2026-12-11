FROM node:22-alpine

ENV NODE_ENV=production
WORKDIR /app

# Dependencies first, so this layer is rebuilt only when they change.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY src ./src
COPY scripts ./scripts

# Inside a container the gateway has to listen on every interface. What decides who can
# reach it is the port you publish: keep it on 127.0.0.1 (see docker-compose.yml) unless a
# reverse proxy with HTTPS sits in front.
ENV HOST=0.0.0.0 \
    PORT=3000 \
    DATA_DIR=/app/data

# The WhatsApp session lives here: mount a volume, or the number must be linked again after every update.
RUN mkdir -p /app/data && chown node:node /app/data
VOLUME ["/app/data"]

USER node
EXPOSE 3000

# Liveness only: the container is healthy as soon as the API answers, linked to WhatsApp or not.
# To monitor the WhatsApp connection itself, poll GET /health (200 = connected, 503 = not connected).
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health').then(() => process.exit(0), () => process.exit(1))"

CMD ["node", "src/index.js"]
