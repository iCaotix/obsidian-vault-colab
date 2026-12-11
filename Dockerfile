# The Vault Colab service (design doc: Deployment). Node runs the
# TypeScript sources directly, and the service bundles its admin page with
# esbuild when it starts, so there is no build step.
#
#   docker build -t vault-colab .
#
# Pinned to an exact Node release, by tag and by digest. Change both together.
FROM node:24.22.3-trixie-slim@sha256:af02d57b57719b9657a45199a79264a9437940cd55b3c7b3fc99615654f124a0

# git does every repo operation; openssh-client brings ssh, ssh-keygen (deploy
# keys) and ssh-keyscan (host key pinning); tini reaps the git and ssh children.
RUN apt-get update \
  && apt-get install -y --no-install-recommends git openssh-client ca-certificates tini \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
# Every workspace's package.json, so npm ci accepts the lock file; only the
# service's production dependencies are installed.
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/service/package.json packages/service/
COPY packages/plugin/package.json packages/plugin/
RUN npm ci --omit=dev --ignore-scripts --workspace @vault-colab/service \
  && npm cache clean --force
COPY packages/shared/src packages/shared/src
COPY packages/service/src packages/service/src

# NO_COLOR keeps colour codes out of the access log.
ENV NODE_ENV=production \
  NO_COLOR=1 \
  VAULT_COLAB_DATA_DIR=/data \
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
