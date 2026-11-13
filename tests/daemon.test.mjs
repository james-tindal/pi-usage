/**
 * The pi-quota daemon: one process owns the shared report, asks one window at a
 * time to fetch a family, and broadcasts the result.
 *
 * Every test runs against a temp cache directory. No provider is contacted: the
 * fetch answers are fabricated here, and the daemon never fetches on its own.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { startDaemon } from "../src/daemon.js";
import { connectDaemon, resolveSocketPath } from "../src/daemon-client.js";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** @param {string} family */
function fragmentFor(family) {
  return {
    providers: [{
      family,
      label: family,
      account: "test",
      plan: null,
      error: null,
      ok: true,
      expiresInMin: null,
      updatedAt: new Date().toISOString(),
      windows: [{ id: "5h", label: "5h", usedPercent: 10, remainingPercent: 90, resetsAt: null, resetsInSec: null, note: null }],
    }],
    byFamily: {},
    sources: ["test"],
    warnings: [],
    generatedAt: new Date().toISOString(),
  };
}

/** A temp cache location, so nothing under the real ~/.cache is touched. */
function tempOptions(overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-daemon-test-"));
  return {
    path: join(root, "pi-quota", "usage.json"),
    fetchTimeoutMs: 300,
    tickMs: 100_000,
    ...overrides,
  };
}

test("a window's fetch is merged, written to usage.json and broadcast to every window", async () => {
  const options = tempOptions();
  const daemon = await startDaemon(options);
  assert.ok(daemon, "a fresh daemon owns the socket");
  const reports = [];
  const client = await connectDaemon({
    onReport: (message) => reports.push(message),
    onFetch: async (family) => ({ fragment: fragmentFor(family), claudeSource: "pi" }),
    onClose: () => {},
    onError: (error) => assert.fail(error.message),
  }, options);
  try {
    client.hello(["claude"]);
    await wait(100);
    const latest = reports.at(-1);
    assert.deepEqual(latest.report.providers.map((provider) => provider.family), ["claude"]);
    assert.ok(typeof latest.fetchedAtMs.claude === "number", "the fetch time is broadcast");
    const onDisk = JSON.parse(readFileSync(options.path, "utf-8"));
    assert.equal(onDisk.key, "claude-source:pi");
    assert.deepEqual(onDisk.report.providers.map((provider) => provider.family), ["claude"]);
  } finally {
    client.close();
    daemon.stop();
  }
});

test("a window that stops answering is skipped and the next window gets the fetch", async () => {
  const options = tempOptions();
  const daemon = await startDaemon(options);
  assert.ok(daemon);
  const asked = [];
  const hung = await connectDaemon({
    onReport: () => {},
    onFetch: () => {
      asked.push("hung");
      return new Promise(() => {});
    },
    onClose: () => {},
    onError: (error) => assert.fail(error.message),
  }, options);
  const reports = [];
  const good = await connectDaemon({
    onReport: (message) => reports.push(message),
    onFetch: async (family) => {
      asked.push("good");
      return { fragment: fragmentFor(family) };
    },
    onClose: () => {},
    onError: (error) => assert.fail(error.message),
  }, options);
  try {
    hung.hello(["claude"]);
    await wait(50);
    good.hello(["claude"]);
    await wait(600);
    assert.deepEqual(asked, ["hung", "good"]);
    assert.ok(reports.at(-1).report.providers.some((provider) => provider.family === "claude"));
  } finally {
    hung.close();
    good.close();
    daemon.stop();
  }
});

test("a window that reports a failed fetch is not asked again until the next tick", async () => {
  const options = tempOptions({ tickMs: 100_000 });
  const daemon = await startDaemon(options);
  assert.ok(daemon);
  const asked = [];
  const failing = await connectDaemon({
    onReport: () => {},
    onFetch: async (family) => {
      asked.push(family);
      throw new Error("upstream refused");
    },
    onClose: () => {},
    onError: (error) => assert.fail(error.message),
  }, options);
  try {
    failing.hello(["codex"]);
    await wait(100);
    failing.requestRefresh(false);
    await wait(100);
    assert.deepEqual(asked, ["codex"]);
    assert.ok(readFileSync(join(options.path, "..", "daemon.log"), "utf-8").includes("codex fetch failed"));
  } finally {
    failing.close();
    daemon.stop();
  }
});

test("a live socket owned by one daemon makes a second daemon yield", async () => {
  const options = tempOptions();
  const first = await startDaemon(options);
  assert.ok(first);
  try {
    const second = await startDaemon(options);
    assert.equal(second, null);
  } finally {
    first.stop();
  }
});

test("a socket file left behind by a crash is replaced", async () => {
  const options = tempOptions();
  mkdirSync(dirname(options.path), { recursive: true });
  writeFileSync(resolveSocketPath(options), "");
  const daemon = await startDaemon(options);
  assert.ok(daemon, "a stale socket file must not block a new daemon");
  daemon.stop();
});

test("a window with no daemon running starts one", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-daemon-spawn-"));
  const previous = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = root;
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = previous;
  });
  const options = { path: join(root, "pi-quota", "usage.json") };
  const reports = [];
  const client = await connectDaemon({
    onReport: (message) => reports.push(message),
    onFetch: async (family) => ({ fragment: fragmentFor(family) }),
    onClose: () => {},
    onError: (error) => assert.fail(error.message),
  }, options);
  try {
    client.hello(["claude"]);
    await wait(800);
    assert.ok(reports.at(-1).report.providers.some((provider) => provider.family === "claude"));
  } finally {
    client.close();
  }
});
