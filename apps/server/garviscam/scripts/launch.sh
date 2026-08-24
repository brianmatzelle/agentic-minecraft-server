#!/bin/bash
# Launch the modded client under Xvfb. Usage: launch.sh [offline|online] [WxH]
# offline: -u GarvisCam, can't join online-mode servers — render testing only.
# online:  -l "$GARVISCAM_LOGIN" (MSA session cached in /data/work after
#          `portablemc login`), joins the real server.
#
# Joins through the WAKE PROXY (lazymc on the host gateway), not the `minecraft`
# service name: the server sleeps when empty now, and only a join via lazymc
# wakes it. The camera is a real logged-in player, so a running GarvisCam keeps
# the server awake for as long as it is connected — that is intended (the TV
# needs a live world) but it does mean "start the camera" == "the server stays
# up". See docs/sleep-on-idle.md.
set -euo pipefail
MODE="${1:-offline}"
RES="${2:-960x540}"
NEO_ID="neoforge-21.1.242"

# display is owned by the container entrypoint — just wait for it
for _ in $(seq 1 20); do xdpyinfo -display :99 >/dev/null 2>&1 && break; sleep 0.5; done
xdpyinfo -display :99 >/dev/null 2>&1 || { echo "display :99 not up"; exit 1; }
export LIBGL_ALWAYS_SOFTWARE=1 GALLIUM_DRIVER=llvmpipe

# FML's early loading window mishandles headless GL contexts — skip it.
FML_TOML="$PMC_WORK/config/fml.toml"
[ -f "$FML_TOML" ] && sed -i 's/earlyWindowControl = true/earlyWindowControl = false/' "$FML_TOML"

ARGS=(--main-dir "$PMC_MAIN" --work-dir "$PMC_WORK"
      start "$NEO_ID" --resolution "$RES"
      --jvm-args "-Xmx6G -Xms2G -Dorg.lwjgl.librarypath=/data/lwjgl-arm64")
case "$MODE" in
  offline) ARGS+=(-u GarvisCam) ;;
  online)  ARGS+=(-l "${GARVISCAM_LOGIN:?set GARVISCAM_LOGIN}" -s "${GARVISCAM_SERVER:-host.docker.internal}") ;;
esac
echo "launching $NEO_ID ($MODE, $RES) — log: /data/client.log"
exec portablemc "${ARGS[@]}" > /data/client.log 2>&1
