#!/bin/sh
# lazymc treats THIS process as the Minecraft server: spawning it means "start",
# SIGTERM means "stop", and its exit means "the server is gone". Same contract as
# the AWS shim (packages/tenant-stack/src/router.ts), only the verbs differ —
# there it is `aws ec2 start-instances`, here it is a POST to the waker sidecar,
# which owns the docker socket and the RAM gate.
#
# Never runs the server itself and never touches docker: the process holding the
# public port must not also hold a root-equivalent capability.
set -u

WAKER="${WAKER_URL:-http://127.0.0.1:8195}"
AUTH="Authorization: Bearer ${WAKER_TOKEN:?set WAKER_TOKEN}"
POLL="${WAKER_POLL_S:-10}"

log() { echo "[shim] $*"; }

# SIGTERM from lazymc = "go to sleep". The waker's /sleep is synchronous and the
# server's stop_grace_period is 120s (a modded save takes a while), so allow
# more than that before giving up — lazymc's stop_timeout is the outer bound.
stop() {
  log "stop requested — asking waker to sleep the server"
  curl -fsS -m 180 -X POST -H "$AUTH" "$WAKER/sleep" >/dev/null 2>&1 \
    || log "WARNING: /sleep failed — server may still be running"
  exit 0
}
trap stop TERM INT

log "wake requested"
# Blocks while the waker waits for RAM to free up, so allow the full gate window
# plus slack. A refusal (RAM gate, missing container) exits non-zero: lazymc then
# reports the server as stopped rather than pretending it is booting, and the
# next join attempt retries from scratch.
if ! curl -fsS -m 300 -X POST -H "$AUTH" "$WAKER/wake"; then
  log "wake REFUSED by waker — staying asleep"
  exit 1
fi

# Stay alive as long as the container is up. If the server dies or is stopped
# out of band, exit so lazymc goes back to advertising a sleeping server.
while :; do
  running="$(curl -fsS -m 10 -H "$AUTH" "$WAKER/status" 2>/dev/null \
             | tr -d ' ' | sed -n 's/.*"running":\([a-z]*\).*/\1/p')"
  if [ "$running" != "true" ]; then
    log "server no longer running (status=${running:-unreachable}) — exiting"
    exit 0
  fi
  # `sleep &  wait` rather than a bare sleep: a plain sleep would delay the
  # SIGTERM trap by up to POLL seconds on every sleep request.
  sleep "$POLL" & wait $!
done
