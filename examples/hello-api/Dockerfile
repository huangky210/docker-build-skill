FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY api ./api
EXPOSE 8080
CMD ["node", "api/server.mjs"]
