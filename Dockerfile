FROM node:lts-alpine

RUN apk add --no-cache tini

ENV NODE_ENV=production

# pnpm 版本与 CI（.github/workflows/ci-check.yml）保持一致，
# 确保 --frozen-lockfile 在两边用同一套解析规则校验 lockfile
RUN npm install -g pnpm@11

USER node

WORKDIR /app

# 先装依赖，利用层缓存：只有 manifest/lockfile 变化才重新安装。
# 必需文件一次拷齐，否则 --frozen-lockfile 找不到 lockfile 会报错。
COPY --chown=node:node package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# --prod 模式下 husky 不会被安装，prepare 脚本会因找不到 husky 而失败，
# 故显式跳过生命周期脚本；本项目生产运行也不依赖任何 postinstall 步骤。
RUN pnpm install --frozen-lockfile --prod --ignore-scripts

# 再拷代码（.dockerignore 已排除本地 node_modules，不会覆盖上面的安装结果）
COPY --chown=node:node . ./

EXPOSE 3000

# 运行时通过 --env-file / -e 注入配置，不要把 .env 打进镜像
CMD [ "/sbin/tini", "--", "node", "app.js" ]
