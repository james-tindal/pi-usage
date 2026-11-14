/**
 * Per-family refresh cadence.
 *
 * The watcher used to run on one clock: refetch everything every 300 s and re-push
 * the same numbers five times in between. Claude genuinely needs that slow clock —
 * Anthropic answers 429 when the usage endpoint is polled every minute — but the
 * other three providers do not, and they were paying for it.
 *
 * These tests pin the split, the merge back into one canonical report, and the fact
 * that a family's own clock survives a restart.
 */

import assert from "node:assert/strict";
import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CLAUDE_TTL_SEC,
  DEFAULT_FAMILY_TTL_SEC,
  readRefreshState,
  resolveFamilyTtls,
  resolveRefreshStatePath,
  staleFamilies,
  writeRefreshState,
} from "../src/refresh.js";

const NOW = 1_800_000_000_000;
const ALL = ["claude", "codex", "antigravity", "opencode-go"];

test("the slow clock is Claude's alone", () => {
  const ttls = resolveFamilyTtls({});
  assert.equal(ttls.claude, CLAUDE_TTL_SEC);
  assert.equal(ttls.codex, DEFAULT_FAMILY_TTL_SEC);
  assert.equal(ttls.antigravity, DEFAULT_FAMILY_TTL_SEC);
  assert.equal(ttls["opencode-go"], DEFAULT_FAMILY_TTL_SEC);
  assert.equal(CLAUDE_TTL_SEC > DEFAULT_FAMILY_TTL_SEC, true);
});

test("the watcher's fetch TTL drives the fast families, not Claude's", () => {
  const ttls = resolveFamilyTtls({ defaultTtlSec: 45 });
  assert.equal(ttls.codex, 45);
  assert.equal(ttls.claude, CLAUDE_TTL_SEC, "Claude keeps its own clock");

  const overridden = resolveFamilyTtls({ defaultTtlSec: 45, claudeTtlSec: 120 });
  assert.equal(overridden.claude, 120);
  assert.equal(overridden.codex, 45);
});

test("only families past their own clock are stale", () => {
  const ttls = resolveFamilyTtls({ defaultTtlSec: 60 });
  const fetchedAtMs = Object.fromEntries(ALL.map((family) => [family, NOW - 90_000]));

  // 90 s ago: the three fast families are stale, Claude (300 s) is not.
  assert.deepEqual(staleFamilies({ fetchedAtMs, ttls, families: ALL, now: NOW }), ["codex", "antigravity", "opencode-go"]);

  // 400 s ago: everything is.
  const old = Object.fromEntries(ALL.map((family) => [family, NOW - 400_000]));
  assert.deepEqual(staleFamilies({ fetchedAtMs: old, ttls, families: ALL, now: NOW }), ALL);
});

test("a family that was never fetched is always stale", () => {
  const ttls = resolveFamilyTtls({});
  assert.deepEqual(staleFamilies({ fetchedAtMs: {}, ttls, families: ALL, now: NOW }), ALL);
  assert.deepEqual(staleFamilies({ fetchedAtMs: { codex: NOW }, ttls, families: ALL, now: NOW }), ["claude", "antigravity", "opencode-go"]);
});

test("the refresh state is private, atomic and survives a rewrite", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-refresh-"));
  const statePath = join(dir, "state.json");

  assert.deepEqual(readRefreshState({ statePath }).fetchedAtMs, {});
  assert.equal(writeRefreshState({ fetchedAtMs: { codex: NOW } }, { statePath }).ok, true);
  assert.equal(statSync(statePath).mode & 0o777, 0o600);
  assert.deepEqual(readRefreshState({ statePath }).fetchedAtMs, { codex: NOW });

  writeRefreshState({ fetchedAtMs: { claude: NOW + 1 } }, { statePath });
  assert.deepEqual(readRefreshState({ statePath }).fetchedAtMs, { claude: NOW + 1 });
  assert.equal(resolveRefreshStatePath({ statePath }), statePath);
});

test("a corrupt refresh state is treated as empty instead of crashing", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-quota-refresh-"));
  const statePath = join(dir, "state.json");
  writeFileSync(statePath, "{ truncated");

  const state = readRefreshState({ statePath });
  assert.deepEqual(state.fetchedAtMs, {});
  assert.match(state.error ?? "", /cannot parse/);
});
