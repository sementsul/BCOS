FROM node:22-alpine AS build

WORKDIR /app
COPY node/package.json node/package-lock.json ./
RUN npm ci
COPY node/tsconfig.json ./
COPY node/src ./src
RUN npm run build

FROM node:22-alpine

ENV NODE_ENV=production
ENV BCOS_RPC_HOST=0.0.0.0
ENV BCOS_RPC_PORT=8545
ENV BCOS_RPC_ALLOW_NON_LOOPBACK=true

WORKDIR /app
COPY node/package.json node/package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist

USER node
EXPOSE 8545
CMD ["node", "dist/cli.js"]
