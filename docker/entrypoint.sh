#!/bin/sh
# teia container entrypoint.
#   serve        run the web server (default)
#   crawl-loop   crawl CRAWL_PAGES pages, recompute trust, sleep CRAWL_EVERY, repeat
#   anything else is passed to the teia CLI, e.g. `docker compose run --rm teia stats`
set -e
cd /app
[ -f /data/seeds.txt ] || cp defaults/seeds.txt /data/seeds.txt
[ -f /data/bangs.txt ] || cp defaults/bangs.txt /data/bangs.txt

teia() { node --disable-warning=ExperimentalWarning src/cli.ts "$@"; }

# First run with an empty database: load the seeds so there's something to crawl.
if [ ! -f /data/teia.db ]; then teia seed /data/seeds.txt; fi

case "$1" in
  serve)
    exec node --disable-warning=ExperimentalWarning src/cli.ts serve --port 3000 ;;
  crawl-loop)
    while true; do
      # Don't fill the disk: skip this round when free space is below MIN_FREE_GB.
      free_kb=$(df -Pk /data | awk 'NR==2 {print $4}')
      if [ "$free_kb" -lt $(( ${MIN_FREE_GB:-5} * 1024 * 1024 )) ]; then
        echo "[$(date -Is)] only $(( free_kb / 1024 / 1024 )) GB free (< ${MIN_FREE_GB:-5} GB); skipping this round"
        sleep "${CRAWL_EVERY:-3h}"; continue
      fi
      echo "[$(date -Is)] checking feeds for new posts"
      teia poll-feeds --limit "${FEED_LIMIT:-8000}" | tail -1 || true
      echo "[$(date -Is)] crawling ${CRAWL_PAGES:-3000} pages"
      teia crawl --max-pages "${CRAWL_PAGES:-3000}" --concurrency "${CRAWL_CONCURRENCY:-16}" \
        | grep -E '^(fetched|trust)' || true
      echo "[$(date -Is)] sleeping ${CRAWL_EVERY:-3h}"
      sleep "${CRAWL_EVERY:-3h}"
    done ;;
  *)
    exec node --disable-warning=ExperimentalWarning src/cli.ts "$@" ;;
esac
