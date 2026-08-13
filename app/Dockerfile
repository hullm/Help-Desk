FROM node:22-alpine

WORKDIR /app

# Dependencies first, so editing source does not re-install them.
COPY package.json package-lock.json* ./
RUN npm install --omit=dev && npm cache clean --force

# Directories are COPYd whole so adding a module needs no Dockerfile edit.
COPY server.mjs ./
COPY lib ./lib
COPY routes ./routes
COPY public ./public

# Stamp every asset URL in the HTML with a content hash: /app.js -> /app.js?v=ab12cd34
#
# Without this a deploy does not reach anyone. Cloudflare caches .js and .css at the edge
# and applies its own Browser Cache TTL, which overrides the `no-cache` the origin sends.
# A phone then runs JavaScript from hours ago against fresh HTML and never revalidates.
#
# The hash is over the asset contents, so it is reproducible and changes only when an
# asset does. New content means a new URL, which no intermediary can serve from cache.
RUN set -eu; \
    V="$(cat public/*.js public/*.css | md5sum | cut -c1-10)"; \
    sed -i -E "s#(src|href)=\"(/[a-z0-9-]+\.(js|css))\"#\1=\"\2?v=$V\"#g" public/*.html; \
    echo "asset version: $V"

# The uploads volume is bind-mounted from the host and owned by root there. Create it at
# build time and hand it to the node user, so the first avatar upload does not fail with
# EACCES on a fresh deployment.
RUN mkdir -p /app/uploads/avatars && chown -R node:node /app/uploads

# Drop root. Only /app/uploads is writable and nothing else on disk is state.
USER node

EXPOSE 8080
CMD ["node", "server.mjs"]
