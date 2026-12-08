#!/bin/sh
# One Railway service runs everything: database migrations, the web app, the
# DM worker and the cron scheduler. If any process exits, the container exits
# and Railway restarts it.
set -u

# SERVICE_MODE=worker: only the DM worker (web app hosted on Vercel, which
# runs migrations and crons itself). Anything else runs the full stack.
if [ "${SERVICE_MODE:-all}" = "worker" ]; then
  exec npm run worker
fi

echo "[start] applying database migrations"
npx prisma migrate deploy || { echo "[start] migration failed" >&2; exit 1; }

PORT="${PORT:-3000}"
# On Render the public URL is known only after creation.
export NEXTAUTH_URL="${NEXTAUTH_URL:-${RENDER_EXTERNAL_URL:-}}"
export CRON_BASE_URL="${CRON_BASE_URL:-http://127.0.0.1:$PORT}"

npx next start -p "$PORT" -H 0.0.0.0 &
WEB=$!
npm run worker &
WORKER=$!
sh scripts/cron.sh &
CRON=$!

trap 'kill $WEB $WORKER $CRON 2>/dev/null' TERM INT

while kill -0 $WEB 2>/dev/null && kill -0 $WORKER 2>/dev/null && kill -0 $CRON 2>/dev/null; do
  sleep 5
done
echo "[start] a process exited, stopping the container" >&2
kill $WEB $WORKER $CRON 2>/dev/null
exit 1
