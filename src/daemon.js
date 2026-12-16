#!/usr/bin/env node
/**
 * pi-quota daemon: the one process that fetches and owns the shared quota report.
 *
 * The daemon decides when a family is due (its own clock), fetches it through the
 * engine, and merges the result into the report. It writes usage.json and
 * refresh-state.json, and broadcasts the report to every connected Pi window.
 *
 * Pi's own OAuth tokens expire, and only a Pi window can renew them (through
 * `getProviderAuth`). So before fetching a family whose Pi token has expired, the
 * daemon asks one connected window to renew it, then reads the renewed token from
 * auth.json itself. Tokens never cross the socket.
 *
 * The daemon exits once the last window has been gone for the idle grace period.
 * The cache it leaves behind is what the next daemon starts from.
 *
 * See daemon-client.js for the wire format.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { checkFreshness, claudeEnvForPiLogin, loadPiCredentials } from "./auth/pi-auth.js";
import { computeBuildId } from "./build-id.js";
import { mergeReportIntoCache, resolveCachePath, writeCache } from "./cache.js";
import { collectFamily as collectEngineFamily, FAMILIES, normalizeClaudeSourceMode } from "./engine.js";
import { readRefreshState, resolveFamilyTtls, staleFamilies, writeRefreshState } from "./refresh.js";
import { resolveSocketPath } from "./daemon-client.js";

/** How often the schedule is checked. Each family still waits for its own clock. */
export const TICK_MS = 60_000;
/** How long the daemon waits after the last window leaves before it exits. */
export const IDLE_EXIT_MS = 10_000;
/** How long a window may take to renew a token before the fetch is abandoned. */
export const RENEW_TIMEOUT_MS = 30_000;

/** The Pi login whose OAuth token expires and has to be renewed through a window. */
const RENEWABLE_PROVIDER_BY_FAMILY = { claude: "anthropic", codex: "openai-codex" };

/**
 * Run the daemon. Resolves to `null` when another daemon already owns the socket.
 *
 * @param {{
 *   path?: string,
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   tickMs?: number,
 *   idleExitMs?: number,
 *   renewTimeoutMs?: number,
 *   collectFamily?: (family: string, options: object) => Promise<any>,
 * }} [options]
 * @returns {Promise<{ socketPath: string, stop: () => void } | null>}
 */
export async function startDaemon(options = {}) {
  const env = options.env ?? process.env;
  const home = options.home;
  const cachePath = resolveCachePath(options);
  const socketPath = resolveSocketPath(options);
  const dir = dirname(cachePath);
  const logPath = join(dir, "daemon.log");
  const statePath = join(dir, "refresh-state.json");
  const tickMs = options.tickMs ?? TICK_MS;
  const idleExitMs = options.idleExitMs ?? IDLE_EXIT_MS;
  const renewTimeoutMs = options.renewTimeoutMs ?? RENEW_TIMEOUT_MS;
  const collect = options.collectFamily ?? collectEngineFamily;
  const ttls = resolveFamilyTtls({ families: FAMILIES });
  const buildId = computeBuildId();
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const stored = readStoredReport(cachePath);
  let report = stored.report;
  let cacheKey = stored.key;
  const fetchedAtMs = { ...readRefreshState({ statePath }).fetchedAtMs };

  /** @type {Map<number, { id: number, socket: import("node:net").Socket, families: Set<string> }>} */
  const clients = new Map();
  /** families being fetched right now */
  const running = new Set();
  /** provider -> the renewal in progress for it */
  const renewals = new Map();
  /** provider -> the function that settles the renewal waiting on a window's answer */
  /** @type {Map<string, { resolve: (renewed: boolean) => void, timer: ReturnType<typeof setTimeout> }>} */
  const renewWaiters = new Map();
  let nextClientId = 1;
  let tickTimer = null;
  let idleTimer = null;
  let stopping = false;

  const server = createServer(onConnection);
  const bound = await bindSocket(server, socketPath, logPath);
  if (!bound) return null;

  tickTimer = setInterval(dispatch, tickMs);
  scheduleIdle();
  log(logPath, `listening on ${socketPath}`);

  /** @param {import("node:net").Socket} socket */
  function onConnection(socket) {
    const client = { id: nextClientId++, socket, families: new Set() };
    clients.set(client.id, client);
    cancelIdle();
    send(client, { type: "build", build: buildId });

    let buffered = "";
    socket.setEncoding("utf-8");
    socket.on("data", (chunk) => {
      buffered += chunk;
      let newline = buffered.indexOf("\n");
      while (newline !== -1) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        if (line.length > 0) handleLine(client, line);
        newline = buffered.indexOf("\n");
      }
    });
    socket.on("error", (error) => log(logPath, `client ${client.id}: ${error.message}`));
    socket.on("close", () => dropClient(client));
  }

  /** @param {{ id: number, socket: import("node:net").Socket, families: Set<string> }} client @param {string} line */
  function handleLine(client, line) {
    try {
      handleMessage(client, JSON.parse(line));
    } catch (error) {
      // A message the daemon cannot act on is a protocol bug in the window.
      // Drop that window and keep the log, instead of crashing every other window's report.
      log(logPath, `client ${client.id}: ${error.message}`);
      client.socket.destroy();
    }
  }

  /** @param {{ id: number, socket: import("node:net").Socket, families: Set<string> }} client @param {any} message */
  function handleMessage(client, message) {
    switch (message.type) {
      case "hello":
        client.families = new Set(message.families);
        if (report) send(client, { type: "report", report, fetchedAtMs });
        dispatch();
        return;
      case "families":
        client.families = new Set(message.families);
        dispatch();
        return;
      case "usage":
        applyUsage(message);
        return;
      case "shutdown":
        // A window found this daemon running older code. Close every window, so each
        // reconnects to the daemon that replaces this one, then exit.
        for (const other of clients.values()) other.socket.destroy();
        stop();
        return;
      case "renewed":
        settleRenewal(message.provider, true, "renewed");
        return;
      case "renew-failed":
        settleRenewal(message.provider, false, message.message);
        return;
      default:
        throw new Error(`unknown message type ${message.type}`);
    }
  }

  /**
   * A Pi window read this family's windows from a provider reply. Put them on the
   * matching account, broadcast at once, and restart that family's clock so the API
   * fetch waits until the updates stop.
   *
   * @param {{ family: string, sourceKind: string, windows: any[], status?: string }} update
   */
  function applyUsage({ family, sourceKind, windows, status }) {
    const providers = report?.byFamily?.[family] ?? [];
    const target = providers.find((provider) => provider.sourceKind === sourceKind);
    if (!target) {
      log(logPath, `usage for ${family}/${sourceKind} matched no account; dropped`);
      return;
    }
    const now = Date.now();
    const updatedAt = new Date(now).toISOString();
    const byFamily = {
      ...report.byFamily,
      [family]: providers.map((provider) => (provider === target ? { ...provider, windows, note: status === "unavailable" ? "subscription-unavailable" : windows.length > 0 && provider.note === "subscription-unavailable" ? null : provider.note, updatedAt } : provider)),
    };
    report = { ...report, byFamily, providers: Object.values(byFamily).flat() };
    fetchedAtMs[family] = now;
    writeRefreshState({ fetchedAtMs }, { statePath });
    writeCache(report, { path: cachePath, key: cacheKey, fetchedAtMs, freshFamilies: [family] });
    broadcast({ type: "report", report, fetchedAtMs });
  }

  /** Families due now: stale by their clocks, and declared by at least one window. */
  function dueFamilies() {
    const declared = new Set();
    for (const client of clients.values()) for (const family of client.families) declared.add(family);
    const stale = staleFamilies({ fetchedAtMs, ttls, families: [...declared], now: Date.now() });
    return stale;
  }

  function dispatch() {
    if (stopping) return;
    for (const family of dueFamilies()) {
      if (running.has(family)) continue;
      startFetch(family);
    }
  }

  /** @param {string} family */
  function startFetch(family) {
    running.add(family);
    broadcast({ type: "fetching", family, active: true });
    void (async () => {
      try {
        const result = await fetchFamily(family);
        acceptResult(family, result);
        broadcast({ type: "family-ok", family });
      } catch (error) {
        // The family keeps its old clock, so the next tick tries again.
        log(logPath, `${family} fetch failed: ${error.message}`);
        broadcast({ type: "family-error", family, message: error.message });
      } finally {
        running.delete(family);
        broadcast({ type: "fetching", family, active: false });
      }
    })();
  }

  /**
   * Renew the family's Pi token first if it has expired, then fetch it.
   *
   * @param {string} family
   */
  async function fetchFamily(family) {
    const provider = RENEWABLE_PROVIDER_BY_FAMILY[family];
    if (provider && hasExpiredCredential(family)) {
      const renewed = await requestRenewal(provider);
      if (!renewed) throw new Error(`the ${provider} token has expired and no window renewed it`);
    }
    // A Pi OAuth login for Claude means Pi's own token is the one to quote.
    const fetchEnv = family === "claude" ? claudeEnvForPiLogin(env, home) : env;
    const collected = await collect(family, { env: fetchEnv, home, localStats: false });
    const failure = collected.byFamily?.[family]?.find((provider) => !provider.ok)?.error ?? null;
    return {
      fragment: collected,
      failure,
      claudeSource: family === "claude" ? normalizeClaudeSourceMode(fetchEnv.PI_QUOTA_CLAUDE_SOURCE) : undefined,
    };
  }

  /** @param {string} family */
  function hasExpiredCredential(family) {
    const { credentials } = loadPiCredentials({ env, home });
    return credentials.some((credential) => credential.family === family && !checkFreshness(credential).fresh);
  }

  /** @param {Record<string, unknown>} message */
  function broadcast(message) {
    for (const client of clients.values()) send(client, message);
  }

  /**
   * Ask one connected window to renew the provider's Pi token. Resolves to whether
   * a window confirmed the renewal before the timeout.
   *
   * @param {string} provider
   * @returns {Promise<boolean>}
   */
  function requestRenewal(provider) {
    const existing = renewals.get(provider);
    if (existing) return existing;
    const client = clients.values().next().value;
    if (!client) return Promise.resolve(false);
    const renewal = new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        renewWaiters.delete(provider);
        log(logPath, `no window answered the ${provider} renewal within ${renewTimeoutMs} ms`);
        resolvePromise(false);
      }, renewTimeoutMs);
      renewWaiters.set(provider, { resolve: resolvePromise, timer });
      send(client, { type: "renew", provider });
    }).finally(() => renewals.delete(provider));
    renewals.set(provider, renewal);
    return renewal;
  }

  /**
   * @param {string} provider
   * @param {boolean} renewed
   * @param {string} detail
   */
  function settleRenewal(provider, renewed, detail) {
    const waiter = renewWaiters.get(provider);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    renewWaiters.delete(provider);
    if (!renewed) log(logPath, `${provider} renewal failed: ${detail}`);
    waiter.resolve(renewed);
  }

  /**
   * Merge one family's fresh result into the report, persist it and tell every window.
   *
   * @param {string} family
   * @param {{ fragment: any, failure: string | null, claudeSource: string | undefined }} result
   */
  function acceptResult(family, { fragment, failure, claudeSource }) {
    // A failed fetch never replaces windows we already hold. Throwing leaves the
    // family's clock alone, so the next tick retries it and startFetch logs it.
    const subscriptionUnavailable = family === "claude"
      && fragment.byFamily?.claude?.some((provider) => provider.note === "subscription-unavailable");
    if (failure && !subscriptionUnavailable && report?.byFamily?.[family]?.length > 0) {
      throw new Error(`${family} fetch failed, keeping last known values: ${failure}`);
    }
    report = mergeReportIntoCache(report, fragment);
    if (!failure || subscriptionUnavailable) fetchedAtMs[family] = Date.now();
    if (family === "claude" && claudeSource !== undefined) {
      cacheKey = `claude-source:${claudeSource}`;
    }
    writeRefreshState({ fetchedAtMs }, { statePath });
    writeCache(report, { path: cachePath, key: cacheKey, fetchedAtMs, freshFamilies: failure && !subscriptionUnavailable ? [] : [family] });
    broadcast({ type: "report", report, fetchedAtMs });
  }

  /** @param {{ socket: import("node:net").Socket }} client @param {Record<string, unknown>} message */
  function send(client, message) {
    if (client.socket.destroyed) return;
    client.socket.write(`${JSON.stringify(message)}\n`);
  }

  /** @param {{ id: number }} client */
  function dropClient(client) {
    if (!clients.delete(client.id)) return;
    if (clients.size === 0) scheduleIdle();
  }

  function scheduleIdle() {
    idleTimer = setTimeout(stop, idleExitMs);
  }

  function cancelIdle() {
    if (!idleTimer) return;
    clearTimeout(idleTimer);
    idleTimer = null;
  }

  function stop() {
    stopping = true;
    clearInterval(tickTimer);
    cancelIdle();
    for (const waiter of renewWaiters.values()) clearTimeout(waiter.timer);
    renewWaiters.clear();
    server.close();
    removeFile(socketPath);
    log(logPath, "stopped: no windows connected");
  }

  return { socketPath, stop };
}

/**
 * The report and cache key on disk, or nothing when there is no cache yet.
 * A cache that exists but cannot be parsed throws: starting from empty would
 * silently replace the numbers it holds on the next write.
 *
 * @param {string} cachePath
 * @returns {{ report: any | null, key: string | null }}
 */
function readStoredReport(cachePath) {
  if (!existsSync(cachePath)) return { report: null, key: null };
  const parsed = JSON.parse(readFileSync(cachePath, "utf-8"));
  if (!Array.isArray(parsed?.report?.providers)) {
    throw new Error(`report cache ${cachePath} has no providers list`);
  }
  return { report: parsed.report, key: typeof parsed.key === "string" ? parsed.key : null };
}

/**
 * Take the socket path. A live socket means another daemon owns it (resolves false).
 * A socket nobody answers on is left over from a crash and is removed.
 *
 * @param {import("node:net").Server} server
 * @param {string} socketPath
 * @param {string} logPath
 * @returns {Promise<boolean>}
 */
async function bindSocket(server, socketPath, logPath) {
  try {
    await listen(server, socketPath);
    return true;
  } catch (error) {
    if (error.code !== "EADDRINUSE") throw error;
  }
  if (await isLive(socketPath)) {
    log(logPath, `another daemon owns ${socketPath}; exiting`);
    return false;
  }
  removeFile(socketPath);
  await listen(server, socketPath);
  return true;
}

/** @param {import("node:net").Server} server @param {string} socketPath */
function listen(server, socketPath) {
  return new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolvePromise(undefined);
    });
  });
}

/** @param {string} socketPath @returns {Promise<boolean>} */
function isLive(socketPath) {
  return new Promise((resolvePromise) => {
    const probe = createConnection(socketPath);
    probe.once("connect", () => {
      probe.destroy();
      resolvePromise(true);
    });
    probe.once("error", () => resolvePromise(false));
  });
}

/** @param {string} path */
function removeFile(path) {
  try {
    unlinkSync(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

/** @param {string} logPath @param {string} message */
function log(logPath, message) {
  appendFileSync(logPath, `${new Date().toISOString()} ${message}\n`, { mode: 0o600 });
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  await startDaemon();
}
