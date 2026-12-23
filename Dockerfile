# teia: a small search engine grown from trusted sites
FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    TEIA_DB=/data/teia.db \
    TEIA_SEEDS=/data/seeds.txt \
    TEIA_BANGS=/data/bangs.txt \
    TEIA_HOST=0.0.0.0

# CA certificates for DuckDB's HTTPS reads of Overture's open data
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY tsconfig.json ./
COPY src ./src
COPY public ./public
# Defaults copied into /data on first start (see entrypoint); your edited copies live in /data.
COPY seeds.txt bangs.txt ./defaults/
COPY docker/entrypoint.sh /entrypoint.sh

RUN mkdir -p /data && chown node:node /data
USER node
# Pre-install DuckDB's S3/HTTP extension so the first places import doesn't download it.
# DuckDB needs a CPU with AVX2; on older CPUs this step is skipped and place imports report why.
RUN node -e "import('@duckdb/node-api').then(async ({DuckDBInstance}) => { const c = await (await DuckDBInstance.create(':memory:')).connect(); await c.run('INSTALL httpfs'); })" \
    || echo "DuckDB can't run on this CPU (needs AVX2); place imports will be unavailable"
VOLUME /data
EXPOSE 3000

HEALTHCHECK --interval=60s --timeout=5s --start-period=30s \
  CMD node -e "fetch('http://127.0.0.1:3000/api/whoami').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/entrypoint.sh"]
CMD ["serve"]
