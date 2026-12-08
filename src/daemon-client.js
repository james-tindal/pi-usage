/**
 * Client side of the pi-quota daemon: connects a Pi window to the socket and
 * starts the daemon when nothing is listening.
 *
 * Wire format: one JSON object per line over a Unix socket.
 *   window -> daemon: hello {families}, families {families},
 *                     renewed {provider}, renew-failed {provider, message}
 *   daemon -> window: report {report, fetchedAtMs}, renew {provider},
 *                     fetching {family, active}, family-ok {family},
 *                     family-error {family, message}
 *
 * The daemon does all fetching. A window's only job for the daemon is to renew a
 * Pi OAuth token when the daemon asks, because only a window can call Pi's
 * `getProviderAuth`.
 */

import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { computeBuildId } from "./build-id.js";
import { resolveCachePath } from "./cache.js";

const DAEMON_PATH = fileURLToPath(new URL("./daemon.js", import.meta.url));
const CONNECT_TIMEOUT_MS = 3_000;
const RETRY_MS = 100;
const BUILD_WAIT_MS = 2_000;

/**
 * The socket sits beside the report cache, so both follow the same XDG/HOME rules.
 *
 * @param {{ path?: string, env?: Record<string, string | undefined>, home?: string }} [options]
 * @returns {string}
 */
export function resolveSocketPath(options = {}) {
  return join(dirname(resolveCachePath(options)), "daemon.sock");
}

/** Thrown when no daemon answers and one could not be started in time. */
export class DaemonUnavailableError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = "DaemonUnavailableError";
  }
}

/**
 * Connect to the daemon, starting it if nothing is listening.
 *
 * @param {{
 *   onReport: (message: { report: unknown, fetchedAtMs: Record<string, number> }) => void,
 *   onRenew: (provider: string) => Promise<void>,
 *   onEvent: (message: { type: string, family: string, active?: boolean, message?: string }) => void,
 *   onClose: () => void,
 *   onError: (error: Error) => void,
 * }} handlers
 * @param {{ path?: string, env?: Record<string, string | undefined>, home?: string }} [options]
 * @returns {Promise<DaemonClient>}
 * @throws {DaemonUnavailableError} when no daemon accepts connections in time.
 */
export async function connectDaemon(handlers, options = {}) {
  const socketPath = resolveSocketPath(options);
  const deadline = Date.now() + CONNECT_TIMEOUT_MS;
  let spawned = false;
  /** @type {Error | null} */
  let spawnFailure = null;
  const buildId = computeBuildId();
  for (;;) {
    try {
      const socket = await connectOnce(socketPath);
      const build = await readBuildLine(socket);
      if (build === buildId) return createClient(socket, handlers);
      // A daemon that is silent, or that reports another build, runs older code. Ask it to
      // exit, then retry: the next connection finds no daemon and starts one from this code.
      socket.end(`${JSON.stringify({ type: "shutdown" })}\n`);
      await sleep(RETRY_MS);
      continue;
    } catch (error) {
      if (!isNotRunning(error)) throw error;
      if (!spawned) {
        spawned = true;
        spawnDaemon(socketPath, (failure) => {
          spawnFailure = failure;
        });
      }
      if (Date.now() >= deadline) {
        const cause = spawnFailure ? `: ${spawnFailure.message}` : "";
        throw new DaemonUnavailableError(`pi-quota daemon did not accept connections at ${socketPath}${cause}`);
      }
      await sleep(RETRY_MS);
    }
  }
}

/**
 * @typedef {{
 *   hello: (families: string[]) => void,
 *   declare: (families: string[]) => void,
 *   close: () => void,
 * }} DaemonClient
 */

/**
 * @param {import("node:net").Socket} socket
 * @param {{
 *   onReport: (message: unknown) => void,
 *   onRenew: (provider: string) => Promise<void>,
 *   onEvent: (message: unknown) => void,
 *   onClose: () => void,
 *   onError: (error: Error) => void,
 * }} handlers
 * @returns {DaemonClient}
 */
function createClient(socket, handlers) {
  let buffered = "";
  socket.setEncoding("utf-8");

  socket.on("data", (chunk) => {
    buffered += chunk;
    let newline = buffered.indexOf("\n");
    while (newline !== -1) {
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      if (line.length > 0) handleLine(line);
      newline = buffered.indexOf("\n");
    }
  });
  socket.on("error", (error) => handlers.onError(error));
  socket.on("close", () => handlers.onClose());

  /** @param {string} line */
  function handleLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      socket.destroy(new Error(`daemon sent a line that is not JSON: ${error.message}`));
      return;
    }
    if (message.type === "report") {
      handlers.onReport(message);
      return;
    }
    if (message.type === "renew") {
      void answerRenew(message.provider);
      return;
    }
    if (message.type === "fetching" || message.type === "family-ok" || message.type === "family-error") {
      handlers.onEvent(message);
      return;
    }
    socket.destroy(new Error(`daemon sent an unknown message type: ${message.type}`));
  }

  /** @param {string} provider */
  async function answerRenew(provider) {
    try {
      await handlers.onRenew(provider);
      send({ type: "renewed", provider });
    } catch (error) {
      send({ type: "renew-failed", provider, message: error?.message ?? String(error) });
    }
  }

  /** @param {Record<string, unknown>} message */
  function send(message) {
    if (socket.destroyed) return;
    socket.write(`${JSON.stringify(message)}\n`);
  }

  return {
    hello: (families) => send({ type: "hello", families }),
    declare: (families) => send({ type: "families", families }),
    usage: (family, sourceKind, windows, status) => send({ type: "usage", family, sourceKind, windows, status }),
    close: () => socket.end(),
  };
}

/** @param {string} socketPath @returns {Promise<import("node:net").Socket>} */
function connectOnce(socketPath) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });
}

/** @param {unknown} error */
function isNotRunning(error) {
  const code = /** @type {{ code?: string }} */ (error)?.code;
  return code === "ENOENT" || code === "ECONNREFUSED";
}

/**
 * Start the daemon detached, so it outlives the window that started it.
 *
 * The daemon's stdout and stderr go to daemon-startup.log beside the socket,
 * so a startup failure leaves a trace.
 *
 * @param {string} socketPath
 * @param {(error: Error) => void} onFailure
 */
function spawnDaemon(socketPath, onFailure) {
  const out = openSync(join(dirname(socketPath), "daemon-startup.log"), "a", 0o600);
  const child = spawn(process.execPath, [DAEMON_PATH], { detached: true, stdio: ["ignore", out, out] });
  closeSync(out);
  child.once("error", onFailure);
  child.unref();
}

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The first line a daemon sends on connect carries its build id. Resolves to null when
 * no line arrives in time, which is what an older daemon does.
 *
 * @param {import("node:net").Socket} socket
 * @returns {Promise<string | null>}
 */
function readBuildLine(socket) {
  return new Promise((resolve, reject) => {
    let buffered = "";
    socket.setEncoding("utf-8");
    const finish = (settle, value) => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      settle(value);
    };
    const timer = setTimeout(() => finish(resolve, null), BUILD_WAIT_MS);
    const onError = (error) => finish(reject, error);
    const onData = (chunk) => {
      buffered += chunk;
      const newline = buffered.indexOf("\n");
      if (newline === -1) return;
      try {
        finish(resolve, JSON.parse(buffered.slice(0, newline)).build ?? null);
      } catch (error) {
        finish(reject, error);
      }
    };
    socket.on("data", onData);
    socket.on("error", onError);
  });
}
