FROM node:26.13.1-bookworm-slim

# Instal dumb-init, sertifikat TLS, dan mysql/mysqldump client untuk db:backup & db:fresh
RUN apt-get update && apt-get install -y --no-install-recommends \
    dumb-init \
    ca-certificates \
    default-mysql-client \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /etc/mysql/mariadb.conf.d \
    && printf '[client]\nssl=0\n\n[mysqldump]\nssl=0\n' > /etc/mysql/mariadb.conf.d/99-docker-client.cnf

ENV NODE_ENV=production \
    PUPPETEER_SKIP_DOWNLOAD=true \
    PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true

WORKDIR /app

# Optimalkan layer caching dengan menginstal dependency terlebih dahulu
COPY package*.json ./
RUN npm ci --omit=dev

# Salin seluruh source code backend (termasuk tests/) dengan kepemilikan non-root
COPY --chown=node:node . .

RUN mkdir -p /app/logs /app/database/backups \
    && chown -R node:node /app/logs /app/database/backups

USER node

EXPOSE 5000

ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "src/server.js"]
