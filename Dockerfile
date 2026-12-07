# One image definition for every service: docker-compose passes the service folder as SERVICE.
FROM node:18-alpine

ARG SERVICE
ENV SERVICE=${SERVICE}
WORKDIR /app

# Dependencies first (cached until a package.json or the lockfile changes).
# npm workspaces need every workspace's package.json to match the lockfile.
COPY package.json package-lock.json ./
COPY common/package.json common/
COPY gateway/package.json gateway/
COPY identity/package.json identity/
COPY catalog/package.json catalog/
COPY ordering/package.json ordering/
COPY e2e/package.json e2e/
COPY stress/package.json stress/
RUN npm ci --omit=dev --workspace=${SERVICE}

COPY common common
COPY ${SERVICE} ${SERVICE}

EXPOSE 3000
CMD node ${SERVICE}/server.js
