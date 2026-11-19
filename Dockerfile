FROM node:24-alpine

WORKDIR /www/example-terminal-backend
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .
ENV NODE_ENV=production
EXPOSE 4567

CMD ["node", "server.js"]
