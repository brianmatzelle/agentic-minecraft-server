# Sleep on idle

**Live since 2026-08-24.** The Minecraft server is **asleep by default**. It wakes
when a whitelisted player tries to join and stops again after 20 idle minutes,
handing **~13 GB of RAM** back to the box in between — the box runs local LLMs
that want that memory, and the server sits empty most of the day.

Nothing about connecting changes for players: the address is the same, the server
still shows up in the multiplayer list, and the only visible difference is that
the first join after a quiet spell says *"Waking the server up — rejoin in about
30 seconds"* and the second one lands them in the world.

## The shape

```
router :25565 ──▶ mc-lazymc (host network)         ← answers pings while asleep
                    │  status ping  → "💤 Asleep — join to wake it"
                    │  login        → run the start shim, hold the client ≤28s
                    ▼  (HTTP, 127.0.0.1:8195)
                  mc-waker (docker socket, no public port)
                    │  1. RAM gate: MemAvailable ≥ WAKER_MIN_FREE_GB
                    │  2. docker start mc-neoforge, watch it boot, retry if it dies
                    ▼
                  mc-neoforge  (127.0.0.1:25566 — no longer public)
```

**lazymc** ([timvisee/lazymc](https://github.com/timvisee/lazymc), v0.2.11) is the
same proxy the AWS side has run in production since 2026-07 as the per-tenant
doorman, now the shared router (`starting.cc`, `packages/tenant-stack/src/router.ts`).
Config: `apps/server/lazymc/lazymc.toml` — the repo is the source of truth.

**waker** (`apps/server/waker/server.js`) is the split that keeps the host-RCE
boundary intact. The docker socket is root-equivalent on this box, and lazymc is
the process parsing packets straight off the internet; it gets no docker access at
all, only the ability to POST "please wake" to a loopback-bound control plane.

## Why "asleep" is the default and stays that way

| | |
|---|---|
| `profiles: ["game"]` on the minecraft service | a bare `docker compose up -d` brings up every sidecar and **leaves the game stopped**. Naming it explicitly (`docker compose up -d minecraft`) auto-enables the profile, so ad-hoc commands still work. |
| `restart: "no"` | docker will not resurrect it on daemon restart or reboot either. lazymc is the only thing that decides when it runs. |
| `oom_score_adj: 500` | if the RAM gate is ever wrong and the box goes OOM, the kernel takes Minecraft — not the 90 GB model someone is mid-experiment with. |

## The RAM gate

Before starting a 12 GB JVM the waker reads `MemAvailable` and requires
`WAKER_MIN_FREE_GB` (default 16 = 12G heap + metaspace/direct buffers/GC + margin).
Below that it polls for `WAKER_WAIT_S` (default 120s) in case a model is being
unloaded, then **refuses the wake** and says so on `WAKER_DISCORD_WEBHOOK` if one
is set. The player sees the "waking up" kick and the server simply does not come
up; the next join retries from scratch.

If `MC_MEMORY` changes, change `WAKER_MIN_FREE_GB` with it.

## Operating it

```bash
cd apps/server
T=$(grep '^WAKER_TOKEN=' .env | cut -d= -f2)

curl -s -H "Authorization: Bearer $T" 127.0.0.1:8195/status | jq   # awake? how much RAM is free?
curl -s -XPOST -H "Authorization: Bearer $T" 127.0.0.1:8195/wake   # wake it now (RAM gate still applies)
curl -s -XPOST -H "Authorization: Bearer $T" 127.0.0.1:8195/sleep  # sleep it now (graceful, world saves)

docker logs -f mc-lazymc     # who tried to join, what state lazymc thinks it is in
docker logs -f mc-waker      # gate decisions, boot watchdog, retries
```

**Keep it awake for a while** (a build session, an event): join and stay on — the
timer only runs while nobody is connected. To pin it up regardless, stop lazymc
from sleeping it by starting the container by hand
(`docker compose up -d minecraft`) *and* leaving lazymc out of the loop — it only
sleeps a server it started itself (see the landmines).

**Turn the whole thing off**: `docker compose stop lazymc`, drop `profiles` and set
`restart: unless-stopped` back on the minecraft service, and republish `25565:25565`.

## Timings, measured on this box

| | |
|---|---|
| cold boot (`docker start` → healthy) | **~42 s** |
| lazymc hold before it gives up and kicks | 28 s (client hard-timeout is 30 s) |
| graceful sleep (stop → RAM back) | ~6 s |
| RAM reclaimed | **~13 GB** |
| idle before sleep | 20 min (`sleep_after`), never within 5 min of waking (`minimum_online_time`) |

Boot is *just* longer than the hold window, which is why the first join gets the
"rejoin in ~30 seconds" kick. lazymc's experimental `lobby` join method would
bridge that gap seamlessly but is unproven against NeoForge — worth revisiting if
the double-join ever gets annoying.

## Landmines

- **Anything that joins the game must go through lazymc.** A client that connects
  to the `minecraft` service name over the compose network is invisible to the
  idle timer, so lazymc would happily sleep the server out from under it.
  `playclient` and `garviscam` therefore join via `host.docker.internal` (the host
  gateway; `extra_hosts` in the compose file). Their launch scripts are **baked
  into the image** — rebuild after editing, or the change silently does nothing.
- **`PLAY_AUTOSTART=1` + `PLAY_JOIN=1` means every reboot wakes the server** and
  holds it awake until the game client is closed, because the phone client
  auto-joins on container start. Set `PLAY_JOIN=0` to have it launch and sit at
  the main menu instead.
- **GarvisCam is a real player.** Running the stadium camera keeps the server
  awake for as long as it is connected. That is intended — the TV needs a live
  world — but "turn the TV on" now also means "the server stays up".
- **A wake touches the internet.** itzg re-resolves the whole modlist against
  Modrinth and pulls the exporter jar from GitHub on *every* start, and there is
  no documented way to skip that check. A five-second DNS blip is enough to kill
  the boot (seen 2026-08-24, first day). The waker retries a failed boot
  `WAKER_START_RETRIES` times and shouts on Discord if it still cannot come up.
- **lazymc only sleeps a server it started.** Restarting lazymc, or starting the
  container out of band (`scripts/deploy.sh`, a manual `up -d minecraft`), leaves
  it believing the server is asleep — so the idle timer will not fire until
  someone joins and leaves again. That is why `deploy.sh` puts the server back to
  sleep itself when nobody is online (`--stay-awake` opts out).
- **`docker compose down` removes the game container**, and a plain `up -d` will
  not recreate it (that is the profile doing its job), so the next join gets a
  409 from the waker instead of a wake. Bring it back with `docker compose
  --profile game create minecraft` or any `scripts/deploy.sh` run — the waker's
  error message says so, and shouts it on Discord.
- **The whitelist is the wake gate** (`wake_whitelist`). Port scanners cannot spin
  up a 12 GB JVM, but it also means a freshly whitelisted player may not be able
  to wake the server until `docker compose restart lazymc`.
- **RCON-only paths do not wake anything.** While the server is asleep, Garvis's
  Discord commands (`/whitelist`, `/give`, moderation) and the Garvis TV tollbooth
  have nothing to talk to. See "Not done yet".

## Not done yet

- **The Garvis bot does not know about sleep.** Its `docker logs -f` tail
  reattaches in a tight loop against a stopped container, and RCON-backed Discord
  commands fail with a raw error instead of "the server is asleep — want me to
  wake it?". The waker's `/wake` is there for exactly that.
- **The tollbooth can sell a command the server cannot run.** Real money, so
  before Garvis TV comes back it should either refuse to sell while the server is
  asleep or wake it on purchase.
