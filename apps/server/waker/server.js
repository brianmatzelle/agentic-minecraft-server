// waker — start/stop the Minecraft container on demand, with a RAM gate.
//
// The box runs local LLMs that transiently hold most of its 121 GB. A 12 GB JVM
// starting into that is not just "slow": the kernel's OOM killer picks the
// biggest RSS, which is the model, so a friend's join could kill a dev session.
// Hence the gate — and hence oom_score_adj on the minecraft service, so if the
// call is wrong anyway, Minecraft is the one that dies.
//
// Control plane only. It never touches the game protocol (that's lazymc) and it
// never runs a shell: every docker call is fixed argv via execFile.
//
//   POST /wake    gate on free RAM, then `docker start`   (auth)
//   POST /sleep   `docker stop` (graceful, world saves)   (auth)
//   GET  /status  running / health / free RAM             (auth)
//   GET  /health  liveness, no auth, no information       (open)

import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';

const PORT = Number(process.env.WAKER_PORT || 8195);
const TOKEN = process.env.WAKER_TOKEN || '';
const CONTAINER = process.env.WAKER_CONTAINER || 'mc-neoforge';
// 12G heap (MEMORY in docker-compose.yml) + metaspace/direct buffers/GC
// structures + margin. Raise MC_MEMORY and this must move with it.
const MIN_FREE_GB = Number(process.env.WAKER_MIN_FREE_GB || 16);
// How long to keep hoping RAM frees up before refusing the wake. A model being
// unloaded takes seconds, so a couple of minutes is generous.
const WAIT_S = Number(process.env.WAKER_WAIT_S || 120);
const POLL_MS = 5000;
// Longer than the container's stop_grace_period so a modded world save finishes.
const STOP_TIMEOUT_S = Number(process.env.WAKER_STOP_TIMEOUT_S || 120);
// A wake is only as reliable as the network at that instant: itzg re-resolves the
// whole modlist against Modrinth and pulls the exporter jar from GitHub on EVERY
// start, and there is no documented way to skip that check. A 5-second DNS
// SERVFAIL is enough to exit the container mid-boot (seen 2026-08-24). Nobody is
// watching a wake the way they watch a deploy, so retry it here.
const START_RETRIES = Number(process.env.WAKER_START_RETRIES || 2);
const BOOT_TIMEOUT_S = Number(process.env.WAKER_BOOT_TIMEOUT_S || 120);
// Whole-request budget, kept under the shim's curl timeout (300s) so the caller
// gets a real answer instead of a dropped connection.
const WAKE_DEADLINE_S = Number(process.env.WAKER_WAKE_DEADLINE_S || 280);
const WEBHOOK = process.env.WAKER_DISCORD_WEBHOOK || '';
const NOTIFY_ALL = process.env.WAKER_NOTIFY_ALL === '1';

if (!TOKEN) { console.error('[waker] WAKER_TOKEN is required'); process.exit(1); }

const log = (...a) => console.log(`[waker ${new Date().toISOString()}]`, ...a);

// --- helpers ---------------------------------------------------------------

const docker = (args, timeoutMs = 30_000) =>
  new Promise((resolve) => {
    execFile('docker', args, { timeout: timeoutMs }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: (stdout || '').trim(), err: (stderr || err?.message || '').trim() }));
  });

/**
 * Free RAM as the kernel sees it. MemAvailable, not MemFree: it accounts for
 * reclaimable page cache, which is what actually matters for "can a 12 GB heap
 * start here". The container shares the host's /proc, so this is the real number.
 */
async function memAvailableGb() {
  const meminfo = await readFile('/proc/meminfo', 'utf8');
  const m = /^MemAvailable:\s+(\d+) kB/m.exec(meminfo);
  if (!m) throw new Error('MemAvailable missing from /proc/meminfo');
  return Number(m[1]) / 1024 / 1024;
}

async function containerState() {
  const r = await docker(['inspect', '-f',
    '{{.State.Running}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}', CONTAINER]);
  if (!r.ok) return { exists: false, running: false, health: 'absent' };
  const [running, health] = r.out.split('|');
  // Docker keeps the LAST health result on a stopped container, so a cleanly
  // slept server would otherwise report "unhealthy" forever. It isn't unhealthy,
  // it's off.
  if (running !== 'true') return { exists: true, running: false, health: 'stopped' };
  return { exists: true, running: true, health };
}

async function notify(text) {
  if (!WEBHOOK) return;
  try {
    await fetch(WEBHOOK, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: text }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e) { log('discord notify failed:', e.message); }
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

// Every wake/sleep runs through one chain. Two joins landing at once must not
// race two `docker start`s, and a sleep must never overlap a wake.
let chain = Promise.resolve();
const serialize = (fn) => {
  const next = chain.then(fn, fn);
  chain = next.catch(() => {});
  return next;
};

// --- verbs -----------------------------------------------------------------

async function wake() {
  const state = await containerState();
  if (!state.exists) {
    const msg = `container ${CONTAINER} does not exist — run scripts/deploy.sh ` +
                `(or: docker compose --profile game create minecraft)`;
    log('WAKE FAILED:', msg);
    await notify(`⚠️ Minecraft wake failed: ${msg}`);
    return { status: 409, body: { ok: false, error: msg } };
  }
  if (state.running) {
    log('wake: already running');
    return { status: 200, body: { ok: true, already: true, ...state } };
  }

  // --- RAM gate ---
  const deadline = Date.now() + WAIT_S * 1000;
  let free = await memAvailableGb();
  if (free < MIN_FREE_GB) {
    log(`wake: only ${free.toFixed(1)} GB available, need ${MIN_FREE_GB} — waiting up to ${WAIT_S}s`);
  }
  while (free < MIN_FREE_GB && Date.now() < deadline) {
    await sleepMs(POLL_MS);
    free = await memAvailableGb();
  }
  if (free < MIN_FREE_GB) {
    const msg = `not enough RAM to wake: ${free.toFixed(1)} GB available, need ${MIN_FREE_GB} GB`;
    log('WAKE REFUSED:', msg);
    await notify(`⛔ Minecraft stayed asleep — ${msg}. Free some RAM and the next join will wake it.`);
    return { status: 503, body: { ok: false, error: msg, memAvailableGb: Number(free.toFixed(1)) } };
  }

  const budget = Date.now() + WAKE_DEADLINE_S * 1000;
  let lastError = 'unknown';

  for (let attempt = 1; attempt <= 1 + START_RETRIES; attempt++) {
    log(`wake: starting ${CONTAINER} (attempt ${attempt}, ${free.toFixed(1)} GB available)`);
    const r = await docker(['start', CONTAINER], 120_000);
    if (!r.ok) {
      lastError = `docker start: ${r.err}`;
      log('WAKE:', lastError);
    } else {
      const boot = await waitForBoot(budget);
      if (boot.ok) {
        log(`wake: server ${boot.reason} after ${boot.waited}s`);
        if (NOTIFY_ALL) await notify(`▶️ Minecraft server is up (${boot.waited}s, ${free.toFixed(1)} GB free).`);
        return { status: 202, body: { ok: true, started: true, bootSeconds: boot.waited,
                                      memAvailableGb: Number(free.toFixed(1)) } };
      }
      lastError = boot.reason;
      log(`wake: boot failed — ${lastError}`);
      // A boot that is merely SLOW is not a failure to retry: the container is
      // still running, and restarting it would only make it slower. Hand it to
      // lazymc, which polls the game port on its own schedule.
      if (boot.stillRunning) {
        log('wake: still booting past the timeout — leaving it to lazymc');
        return { status: 202, body: { ok: true, started: true, slow: true } };
      }
    }
    if (Date.now() > budget) break;
    if (attempt <= START_RETRIES) {
      log('wake: retrying in 10s');
      await sleepMs(10_000);
    }
  }

  log('WAKE FAILED:', lastError);
  await notify(`⚠️ Minecraft failed to wake after ${1 + START_RETRIES} attempts: ${lastError}`);
  return { status: 500, body: { ok: false, error: lastError } };
}

/**
 * Wait for a just-started container to be up, or to die trying. `healthy` is the
 * same signal scripts/deploy.sh gates on (itzg's mc-health), so "up" means the
 * same thing in both places.
 */
async function waitForBoot(budget) {
  const deadline = Math.min(Date.now() + BOOT_TIMEOUT_S * 1000, budget);
  const startedAt = Date.now();
  const waited = () => Math.round((Date.now() - startedAt) / 1000);
  while (Date.now() < deadline) {
    await sleepMs(3000);
    const st = await containerState();
    if (!st.running) {
      // Died during boot. The last few log lines are what a human would want in
      // the Discord message, so grab them while they are still fresh.
      const logs = await docker(['logs', '--tail', '25', CONTAINER]);
      const line = (logs.err || logs.out || '').split('\n')
        .map((l) => l.replace(/\x1b\[[0-9;]*[mK]/g, '').trim())
        .filter((l) => /error|exception|failed/i.test(l) && !/^\s*at /.test(l))
        .pop() || 'container exited during boot';
      return { ok: false, stillRunning: false, waited: waited(), reason: line.slice(0, 300) };
    }
    if (st.health === 'healthy') return { ok: true, stillRunning: true, waited: waited(), reason: 'healthy' };
    // No healthcheck on the image (shouldn't happen with itzg): call it up once
    // it has survived long enough to be past the crash-on-boot window.
    if (st.health === 'none' && waited() >= 30) {
      return { ok: true, stillRunning: true, waited: waited(), reason: 'running (no healthcheck)' };
    }
  }
  return { ok: false, stillRunning: true, waited: waited(), reason: `still booting after ${waited()}s` };
}

async function doSleep() {
  const state = await containerState();
  if (!state.exists) return { status: 409, body: { ok: false, error: `no container ${CONTAINER}` } };
  if (!state.running) return { status: 200, body: { ok: true, already: true } };

  log(`sleep: stopping ${CONTAINER} (up to ${STOP_TIMEOUT_S}s for the world save)`);
  const r = await docker(['stop', '-t', String(STOP_TIMEOUT_S), CONTAINER], (STOP_TIMEOUT_S + 30) * 1000);
  if (!r.ok) {
    log('SLEEP FAILED:', r.err);
    await notify(`⚠️ Minecraft sleep failed: ${r.err}`);
    return { status: 500, body: { ok: false, error: r.err } };
  }
  const free = await memAvailableGb();
  log(`sleep: stopped — ${free.toFixed(1)} GB available`);
  if (NOTIFY_ALL) await notify(`💤 Minecraft server asleep — ${free.toFixed(1)} GB free.`);
  return { status: 200, body: { ok: true, stopped: true, memAvailableGb: Number(free.toFixed(1)) } };
}

// --- http ------------------------------------------------------------------

function authed(req) {
  const got = Buffer.from((req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
  const want = Buffer.from(TOKEN);
  return got.length === want.length && timingSafeEqual(got, want);
}

const send = (res, status, body) => {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
};

createServer(async (req, res) => {
  const url = (req.url || '').split('?')[0];

  if (url === '/health') return send(res, 200, { ok: true });
  if (!authed(req)) return send(res, 401, { ok: false, error: 'unauthorized' });

  try {
    if (req.method === 'POST' && url === '/wake') {
      const r = await serialize(wake);
      return send(res, r.status, r.body);
    }
    if (req.method === 'POST' && url === '/sleep') {
      const r = await serialize(doSleep);
      return send(res, r.status, r.body);
    }
    if (req.method === 'GET' && url === '/status') {
      const [state, free] = await Promise.all([containerState(), memAvailableGb()]);
      return send(res, 200, { ok: true, ...state, memAvailableGb: Number(free.toFixed(1)), minFreeGb: MIN_FREE_GB });
    }
    return send(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    log('request failed:', e.stack || e.message);
    return send(res, 500, { ok: false, error: e.message });
  }
}).listen(PORT, () => log(`listening on :${PORT} — container=${CONTAINER} minFree=${MIN_FREE_GB}GB wait=${WAIT_S}s`));
