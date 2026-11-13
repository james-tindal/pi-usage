#!/usr/bin/env node
/**
 * pi-quota daemon: the one process that owns the shared quota report.
 *
 * Pi windows connect over a Unix socket beside the report cache. The daemon decides
 * when a family is due and asks one connected window to fetch it: only a window
 * holds Pi's OAuth tokens, so the daemon never fetches. A returned result is merged
 * into the report, written to usage.json and refresh-state.json, and broadcast to
 * every window. Once the last window has gone for the idle grace period, the daemon
 * exits. The cache it leaves behind is what the next daemon starts from.
 *
 * See daemon-client.js for the wire format.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { resolveCachePath, writeCache } from "./cache.js";
import { FAMILIES, normalizeClaudeSourceMode } from "./engine.js";
import { mergeReports, readRefreshState, resolveFamilyTtls, staleFamilies, writeRefreshState } from "./refresh.js";
import { resolveSocketPath } from "./daemon-client.js";

/** How often the schedule is checked. Each family still waits for its own clock. */
export const TICK_MS = 60_000;
/** How long a window may hold a fetch before the daemon moves it to another window. */
export const FETCH_TIMEOUT_MS = 30_000;
/** How long the daemon waits after the last window leaves before it exits. */
export const IDLE_EXIT_MS = 10_000;

/**
 * Run the daemon. Resolves to `null` when another daemon already owns the socket.
 *
 * @param {{
 *   path?: string,
 *   env?: Record<string, string | undefined>,
 *   home?: string,
 *   tickMs?: number,
 *   fetchTimeoutMs?: number,
 *   idleExitMs?: number,
 * }} [options]
 * @returns {Promise<{ socketPath: string, stop: () => void } | null>}
 */
export async function startDaemon(options = {}) {
  const cachePath = resolveCachePath(options);
  const socketPath = resolveSocketPath(options);
  const logPath = join(dirname(cachePath), "daemon.log");
  mkdirSync(dirname(cachePath), { recursive: true, mode: 0o700 });
  const tickMs = options.tickMs ?? TICK_MS;
  const fetchTimeoutMs = options.fetchTimeoutMs ?? FETCH_TIMEOUT_MS;
  const idleExitMs = options.idleExitMs ?? IDLE_EXIT_MS;
  const ttls = resolveFamilyTtls({ families: FAMILIES });

  const stored = readStoredReport(cachePath);
  let report = stored.report;
  let cacheKey = stored.key;
  const statePath = join(dirname(cachePath), "refresh-state.json");
  const fetchedAtMs = { ...readRefreshState({ statePath }).fetchedAtMs };

  /** @type {Map<number, { id: number, socket: import("node:net").Socket, families: Set<string>, unavailable: Set<string>, unresponsive: boolean }>} */
  const clients = new Map();
  /** family -> the window it was asked of, and the timer that gives up on it */
  /** @type {Map<string, { client: { id: number }, timer: ReturnType<typeof setTimeout> }>} */
  const pending = new Map();
  /** families a window asked to refresh now, regardless of their clocks */
  const forced = new Set();
  let nextClientId = 1;
  let tickTimer = null;
  let idleTimer = null;
  let stopping = false;

  const server = createServer(onConnection);
  const bound = await bindSocket(server, socketPath, logPath);
  if (!bound) return null;

  tickTimer = setInterval(() => {
    for (const client of clients.values()) client.unavailable.clear();
    dispatch();
  }, tickMs);
  scheduleIdle();
  log(logPath, `listening on ${socketPath}`);

  /** @param {import("node:net").Socket} socket */
  function onConnection(socket) {
    const client = {
      id: nextClientId++,
      socket,
      families: new Set(),
      unavailable: new Set(),
      unresponsive: false,
    };
    clients.set(client.id, client);
    cancelIdle();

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

  /** @param {{ id: number, socket: import("node:net").Socket, families: Set<string>, unavailable: Set<string>, unresponsive: boolean }} client @param {string} line */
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

  /** @param {{ id: number, socket: import("node:net").Socket, families: Set<string>, unavailable: Set<string>, unresponsive: boolean }} client @param {any} message */
  function handleMessage(client, message) {
    switch (message.type) {
      case "hello":
        client.families = new Set(message.families);
        send(client, { type: "report", report, fetchedAtMs });
        dispatch();
        return;
      case "families":
        client.families = new Set(message.families);
        dispatch();
        return;
      case "refresh":
        if (message.force) for (const family of client.families) forced.add(family);
        dispatch();
        return;
      case "result":
        if (!settle(client, message.family)) return;
        client.unresponsive = false;
        forced.delete(message.family);
        acceptResult(message.family, message.fragment, message.claudeSource);
        dispatch();
        return;
      case "error":
        if (!settle(client, message.family)) return;
        client.unresponsive = false;
        client.unavailable.add(message.family);
        log(logPath, `${message.family} fetch failed on client ${client.id}: ${message.message}`);
        dispatch();
        return;
      default:
        throw new Error(`unknown message type ${message.type}`);
    }
  }

  /** Clears the timer for a family this window was asked to fetch. */
  function settle(client, family) {
    const entry = pending.get(family);
    if (!entry || entry.client.id !== client.id) return false;
    clearTimeout(entry.timer);
    pending.delete(family);
    return true;
  }

  /** Families due now: stale by their clocks, or forced, and at least one window declares them. */
  function dueFamilies() {
    const declared = new Set();
    for (const client of clients.values()) for (const family of client.families) declared.add(family);
    const stale = staleFamilies({ fetchedAtMs, ttls, families: [...declared], now: Date.now() });
    return [...new Set([...stale, ...forced])].filter((family) => declared.has(family));
  }

  function dispatch() {
    if (stopping) return;
    for (const family of dueFamilies()) {
      if (pending.has(family)) continue;
      const client = eligibleClient(family);
      if (client) startFetch(client, family);
    }
  }

  /** The first connected window that declares the family and has not gone quiet or failed on it. */
  function eligibleClient(family) {
    for (const client of clients.values()) {
      if (client.families.has(family) && !client.unresponsive && !client.unavailable.has(family)) return client;
    }
    return null;
  }

  function startFetch(client, family) {
    const timer = setTimeout(() => {
      pending.delete(family);
      client.unresponsive = true;
      log(logPath, `client ${client.id} did not answer the ${family} fetch within ${fetchTimeoutMs} ms`);
      dispatch();
    }, fetchTimeoutMs);
    pending.set(family, { client, timer });
    send(client, { type: "fetch", family });
  }

  /**
   * Merge one family's fresh result into the report, persist it and tell every window.
   *
   * @param {string} family
   * @param {unknown} fragment
   * @param {string | undefined} claudeSource
   */
  function acceptResult(family, fragment, claudeSource) {
    const kept = report ? { ...report, providers: report.providers.filter((provider) => provider.family !== family) } : null;
    report = mergeReports([kept, fragment], { families: FAMILIES });
    fetchedAtMs[family] = Date.now();
    if (family === "claude" && claudeSource !== undefined) {
      cacheKey = `claude-source:${normalizeClaudeSourceMode(claudeSource)}`;
    }
    writeRefreshState({ fetchedAtMs }, { statePath });
    writeCache(report, { path: cachePath, key: cacheKey, fetchedAtMs, freshFamilies: [family] });
    for (const client of clients.values()) send(client, { type: "report", report, fetchedAtMs });
  }

  /** @param {{ socket: import("node:net").Socket }} client @param {Record<string, unknown>} message */
  function send(client, message) {
    if (client.socket.destroyed) return;
    client.socket.write(`${JSON.stringify(message)}\n`);
  }

  /** @param {{ id: number }} client */
  function dropClient(client) {
    if (!clients.delete(client.id)) return;
    for (const [family, entry] of pending) {
      if (entry.client.id !== client.id) continue;
      clearTimeout(entry.timer);
      pending.delete(family);
    }
    if (clients.size === 0) scheduleIdle();
    else dispatch();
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
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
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
