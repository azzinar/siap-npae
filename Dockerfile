FROM node:20-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.js mailer.js actions.js pdf-realisasi.js seed.json ./
COPY test/mail-test.js ./test/
COPY public ./public
ENV NODE_ENV=production DB_FILE=/data/npae.db
RUN mkdir -p /data && chown node:node /data
VOLUME ["/data"]
EXPOSE 8080
USER node
CMD ["node", "server.js"]
