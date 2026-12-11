FROM node:22-alpine

# Install tzdata so SQLite and system localtime respect TZ (e.g. Asia/Ho_Chi_Minh)
RUN apk add --no-cache tzdata

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev && npm cache clean --force

COPY index.js ./
COPY src ./src
COPY public ./public

# Pre-create data folder owned by non-root `node` user (copied into named Docker volume on first mount)
RUN mkdir -p /app/data && chown -R node:node /app

ENV NODE_ENV=production
ENV PORT=8080
ENV DB_PATH=/app/data/radar.db

USER node
EXPOSE 8080

CMD ["node", "index.js"]
