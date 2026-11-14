/**
 * Per-family refresh cadence.
 *
 * The watcher used to run on a single clock: refetch every provider every 300 s and
 * re-push the same numbers five times in between, so a card could show a value up to
 * five minutes old while looking freshly published.
 *
 * The slow clock exists for one reason, and it only applies to one provider:
 * Anthropic's usage endpoint answers `429` when it is polled every minute. Every
 * other provider is happy at a minute, and a throttle is already handled by
 * `backoff.js` (that family pauses for at least five minutes), so a short clock
 * cannot hammer anything.
 *
 * This module gives each family its own clock, fetches only what is stale, and
 * merges the result back into the one canonical report every other surface reads.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { FAMILIES } from "./engine.js";

/** Claude pays for the slow clock; everything else is happy at a minute. */
export const CLAUDE_TTL_SEC = 300;
export const DEFAULT_FAMILY_TTL_SEC = 60;

/**
 * @param {{ claudeTtlSec?: number, defaultTtlSec?: number, families?: string[] }} [options]
 * @returns {Record<string, number>}
 */
export function resolveFamilyTtls(options = {}) {
  const defaultTtl = options.defaultTtlSec ?? DEFAULT_FAMILY_TTL_SEC;
  const claudeTtl = options.claudeTtlSec ?? CLAUDE_TTL_SEC;
  /** @type {Record<string, number>} */
  const ttls = {};
  for (const family of options.families ?? FAMILIES) {
    ttls[family] = family === "claude" ? claudeTtl : defaultTtl;
  }
  return ttls;
}

/**
 * @param {{
 *   fetchedAtMs: Record<string, number>,
 *   ttls: Record<string, number>,
 *   families?: string[],
 *   now?: number,
 * }} options
 * @returns {string[]}
 */
export function staleFamilies(options) {
  const now = options.now ?? Date.now();
  const families = options.families ?? FAMILIES;
  return families.filter((family) => {
    const fetchedAt = options.fetchedAtMs[family];
    // Never fetched is always stale: a missing clock is not a fresh one.
    if (typeof fetchedAt !== "number") return true;
    const ttlSec = options.ttls[family] ?? DEFAULT_FAMILY_TTL_SEC;
    return now - fetchedAt >= ttlSec * 1000;
  });
}

/**
 * @param {{ env?: Record<string, string | undefined>, home?: string, statePath?: string }} [options]
 * @returns {string}
 */
export function resolveRefreshStatePath(options = {}) {
  if (options.statePath) return options.statePath;
  const env = options.env ?? process.env;
  const cacheHome = options.home ? join(options.home, ".cache") : (env.XDG_CACHE_HOME || join(homedir(), ".cache"));
  return join(cacheHome, "pi-quota", "refresh-state.json");
}

/**
 * @param {{ statePath?: string, env?: Record<string, string | undefined>, home?: string }} [options]
 * @returns {{ fetchedAtMs: Record<string, number>, path: string, error?: string }}
 */
export function readRefreshState(options = {}) {
  const path = resolveRefreshStatePath(options);
  if (!existsSync(path)) return { fetchedAtMs: {}, path };

  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, { encoding: "utf-8", flag: "r" }));
  } catch {
    // A half-written clock is not evidence that anything is fresh.
    return { fetchedAtMs: {}, path, error: `cannot parse ${path}` };
  }

  /** @type {Record<string, number>} */
  const fetchedAtMs = {};
  const raw = parsed?.fetchedAtMs;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [family, value] of Object.entries(raw)) {
      if (typeof value === "number" && Number.isFinite(value)) fetchedAtMs[family] = value;
    }
  }
  return { fetchedAtMs, path };
}

/**
 * @param {{ fetchedAtMs: Record<string, number> }} state
 * @param {{ statePath?: string, env?: Record<string, string | undefined>, home?: string }} [options]
 * @returns {{ ok: boolean, path: string, error?: string }}
 */
export function writeRefreshState(state, options = {}) {
  const path = resolveRefreshStatePath(options);
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ fetchedAtMs: state.fetchedAtMs }, null, 2) + "\n", {
      encoding: "utf-8",
      mode: 0o600,
    });
    renameSync(temporary, path);
    return { ok: true, path };
  } catch (error) {
    return { ok: false, path, error: /** @type {{ message?: string }} */ (error)?.message ?? String(error) };
  }
}
