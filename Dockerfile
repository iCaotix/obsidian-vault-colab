# The Vault Collab service (docs/design/deployment.md). Node runs the TypeScript
# sources directly, and the service bundles its admin page with esbuild when it
# starts. Thus there is no build step.
#
#   docker build -t vault-collab .
#
# The tag and the digest give one exact Node release. Change the two together.
FROM node:24.24.0-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7

# git does all the repo operations. openssh-client contains ssh, ssh-keygen (for
# deploy keys) and ssh-keyscan (for host keys). tini removes the git and ssh
# child processes after they end.
RUN apt-get update \
  && apt-get install -y --no-install-recommends git openssh-client ca-certificates tini \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
# npm ci accepts the lock file only with the package.json of each workspace. It
# installs only the production dependencies of the service.
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/service/package.json packages/service/
COPY packages/plugin/package.json packages/plugin/
RUN npm ci --omit=dev --ignore-scripts --workspace @vault-collab/service \
  && npm cache clean --force
COPY packages/shared/src packages/shared/src
COPY packages/service/src packages/service/src

# NO_COLOR prevents color codes in the access log.
ENV NODE_ENV=production \
  NO_COLOR=1 \
  VAULT_COLLAB_DATA_DIR=/data \
  PORT=8080
RUN mkdir /data && chown node:node /data
VOLUME /data
USER node
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/healthz`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

WORKDIR /app/packages/service
ENTRYPOINT ["tini", "--"]
CMD ["node", "src/main.ts"]
