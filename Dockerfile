FROM node:22-alpine AS build

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --include=dev --no-audit --no-fund

COPY tsconfig.json tsconfig.build.json nest-cli.json ./
COPY src ./src
RUN npm run build


FROM node:22-alpine AS runtime

ENV NODE_ENV=production
WORKDIR /app
COPY --chown=node:node package.json package-lock.json ./
COPY .npmrc ./
# 覆盖 .npmrc 的 include=dev，运行时镜像不安装 devDependencies
RUN npm ci --omit=dev --include=prod --no-audit --no-fund && npm cache clean --force

COPY --chown=node:node --from=build /app/dist ./dist

USER node
EXPOSE 8000
CMD ["node", "dist/main.js"]
