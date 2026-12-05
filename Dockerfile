FROM node:22-alpine

WORKDIR /app

# Dependencies first, so a change in the game code does not reinstall them.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY server.js ./
COPY public ./public

# Hosting platforms override PORT; server.js already reads it.
ENV PORT=8080
EXPOSE 8080

CMD ["node", "server.js"]
