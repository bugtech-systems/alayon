FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json server.js ./
COPY public ./public
RUN mkdir -p data && chown node:node data
USER node
EXPOSE 3100
CMD ["node", "server.js"]
