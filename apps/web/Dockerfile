# Production runtime image for the connected Xaviour web app (ECS Fargate, ARM64).
#
# COPY-ONLY: the Next standalone bundle is built on the host by the release
# script (pnpm --filter @xaviour/web build, lockfile-frozen), and this stage
# just packages it. No network access during docker build, no compilers, no
# pnpm, no dev deps, no source tree, no 1Password tooling in the image.
# The standalone bundle's runtime deps are pure JS (pg, react, next server),
# so a host-built bundle runs unchanged on linux/arm64.
#
# Build from the repo root AFTER the host build:
#   docker build -f apps/web/Dockerfile -t xaviour-app .

FROM node:26-alpine
# Image hardening (CASA pass 2): pull the current Alpine security fixes for the
# base packages (openssl et al.) and drop the bundled npm CLI — the standalone
# server never runs npm, and its vendored tree is where most scanner findings live.
RUN apk upgrade --no-cache \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
# RDS TLS verification: the eu-west-1 CA bundle, loaded into Node's trust store.
COPY apps/web/docker/rds-eu-west-1-bundle.pem /certs/rds-eu-west-1-bundle.pem
ENV NODE_EXTRA_CA_CERTS=/certs/rds-eu-west-1-bundle.pem
WORKDIR /app
# Non-root: the stock node user (uid 1000) owns nothing but the app files.
COPY --chown=node:node apps/web/.next/standalone ./
COPY --chown=node:node apps/web/.next/static ./apps/web/.next/static
COPY --chown=node:node apps/web/public ./apps/web/public
# Migration assets: run as a one-off ECS task with a command override —
# node apps/web/scripts/db-migrate-prod.mjs (pg is already in the bundle).
COPY --chown=node:node apps/web/db/migrations ./apps/web/db/migrations
COPY --chown=node:node apps/web/scripts/db-migrate-prod.mjs ./apps/web/scripts/db-migrate-prod.mjs
COPY --chown=node:node apps/web/scripts/db-verify-tidy.mjs ./apps/web/scripts/db-verify-tidy.mjs
COPY --chown=node:node apps/web/scripts/db-fix-tidy-undo-2026-09-05.mjs ./apps/web/scripts/db-fix-tidy-undo-2026-09-05.mjs
COPY --chown=node:node apps/web/scripts/migrate-invited-emails.mjs ./apps/web/scripts/migrate-invited-emails.mjs
COPY --chown=node:node apps/web/scripts/feedback-list.mjs ./apps/web/scripts/feedback-list.mjs
# AWS SDK clients: a flat, exactly pinned npm install prepared on the host
# (docker/sdk-runtime) — pnpm's symlinked store does not survive Next tracing.
COPY --chown=node:node apps/web/docker/sdk-runtime/node_modules /opt/aws-sdk/node_modules
ENV NODE_PATH=/opt/aws-sdk/node_modules
USER node
EXPOSE 3000
CMD ["node", "apps/web/server.js"]
