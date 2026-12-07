FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY data ./data
USER node
EXPOSE 3200
CMD ["node", "src/scripts/bootstrap.js"]
