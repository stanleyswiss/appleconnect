FROM node:22-alpine

WORKDIR /app

# install production deps first (better layer caching)
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund

# app source
COPY server.js ./
COPY lib ./lib
COPY public ./public

ENV NODE_ENV=production
ENV PORT=3010
ENV HOST=0.0.0.0
EXPOSE 3010

# .p8 key + .env are provided at runtime (env_file / bind mount); data persists
# via a mounted volume. See docker-compose.yml.
CMD ["node", "server.js"]
