/**
 * The pi-quota daemon: one process fetches the shared report, renews an expired Pi
 * token through a window when needed, and broadcasts the result.
 *
 * Every test runs against a temp cache and a temp auth.json. The fetch is injected,
 * so no provider is contacted.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { startDaemon } from "../src/daemon.js";
import { connectDaemon, resolveSocketPath } from "../src/daemon-client.js";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls until the condition holds, so a slow run waits instead of failing. */
async function waitFor(condition, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("the condition never held");
    await wait(10);
  }
}

/** @param {string} family */
function fragmentFor(family) {
  const provider = {
      family,
      label: family,
      account: "test",
      plan: null,
      error: null,
      ok: true,
      expiresInMin: null,
      updatedAt: new Date().toISOString(),
      windows: [{ id: "5h", label: "5h", usedPercent: 10, remainingPercent: 90, resetsAt: null, resetsInSec: null, note: null }],
  };
  return {
    providers: [provider],
    byFamily: { [family]: [provider] },
    sources: ["test"],
    warnings: [],
    generatedAt: new Date().toISOString(),
  };
}

/**
 * Temp cache and auth locations, so nothing under the real ~/.cache or ~/.pi is touched.
 *
 * @param {{ collectFamily?: (family: string, options: object) => Promise<any> }} [overrides]
 */
function tempOptions(overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-daemon-test-"));
  const authPath = join(root, "auth.json");
  return {
    path: join(root, "pi-quota", "usage.json"),
    env: { XDG_CACHE_HOME: root, PI_QUOTA_AUTH_PATH: authPath },
    authPath,
    tickMs: 100_000,
    renewTimeoutMs: 300,
    collectFamily: async (family) => fragmentFor(family),
    ...overrides,
  };
}

/** @param {string} authPath @param {number} expiresAtMs */
function writeAnthropicToken(authPath, expiresAtMs) {
  writeFileSync(authPath, JSON.stringify({
    anthropic: { type: "oauth", access: "access-token", refresh: "refresh-token", expires: expiresAtMs },
  }));
}

/** @param {ReturnType<typeof tempOptions>} options */
function logOf(options) {
  return readFileSync(join(dirname(options.path), "daemon.log"), "utf-8");
}

test("the daemon fetches a due family itself, writes it to usage.json and broadcasts it", async () => {
  const options = tempOptions();
  const fetched = [];
  options.collectFamily = async (family) => {
    fetched.push(family);
    return fragmentFor(family);
  };
  const daemon = await startDaemon(options);
  assert.ok(daemon, "a fresh daemon owns the socket");
  const reports = [];
  let client = null;
  try {
    client = await connectDaemon({
      onReport: (message) => reports.push(message),
      onEvent: () => {},
      onRenew: async () => assert.fail("no token has expired"),
      onClose: () => {},
      onError: (error) => assert.fail(error.message),
    }, options);
    client.hello(["claude"]);
    await waitFor(() => reports.length > 0);
    assert.deepEqual(fetched, ["claude"]);
    const latest = reports.at(-1);
    assert.deepEqual(latest.report.providers.map((provider) => provider.family), ["claude"]);
    assert.ok(typeof latest.fetchedAtMs.claude === "number", "the fetch time is broadcast");
    const onDisk = JSON.parse(readFileSync(options.path, "utf-8"));
    assert.equal(onDisk.key, "claude-source:auto");
    assert.deepEqual(onDisk.report.providers.map((provider) => provider.family), ["claude"]);
  } finally {
    client?.close();
    daemon.stop();
  }
});

test("a cold start waits for the first report before sending one", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const options = tempOptions({ collectFamily: async (family) => {
    await gate;
    return fragmentFor(family);
  } });
  const daemon = await startDaemon(options);
  assert.ok(daemon);
  const reports = [];
  const events = [];
  let client = null;
  try {
    client = await connectDaemon({
      onReport: (message) => reports.push(message),
      onEvent: (message) => events.push(message),
      onRenew: async () => {},
      onClose: () => {},
      onError: (error) => assert.fail(error.message),
    }, options);
    client.hello(["codex"]);
    await waitFor(() => events.some((event) => event.type === "fetching" && event.active));
    assert.deepEqual(reports, [], "no null report is sent while the first fetch is pending");
    release();
    await waitFor(() => reports.length > 0);
    assert.deepEqual(reports[0].report.providers.map((provider) => provider.family), ["codex"]);
  } finally {
    release();
    client?.close();
    daemon.stop();
  }
});

test("a failed first fetch is reported and a later successful fetch replaces it", async () => {
  let attempts = 0;
  const options = tempOptions({ tickMs: 20, collectFamily: async (family) => {
    attempts += 1;
    const fragment = fragmentFor(family);
    if (attempts === 1) {
      fragment.providers[0].ok = false;
      fragment.providers[0].error = "fixture failure";
    }
    return fragment;
  } });
  const daemon = await startDaemon(options);
  assert.ok(daemon);
  const reports = [];
  let client = null;
  try {
    client = await connectDaemon({
      onReport: (message) => reports.push(message),
      onEvent: () => {},
      onRenew: async () => {},
      onClose: () => {},
      onError: (error) => assert.fail(error.message),
    }, options);
    client.hello(["codex"]);
    await waitFor(() => reports.length > 0);
    assert.equal(reports[0].report.providers[0].error, "fixture failure");
    assert.equal(reports[0].fetchedAtMs.codex, undefined);
    await waitFor(() => reports.some((message) => message.report.byFamily.codex[0].ok));
    assert.equal(attempts, 2);
    assert.equal(reports.at(-1).report.byFamily.codex[0].error, null);
    assert.equal(typeof reports.at(-1).fetchedAtMs.codex, "number");
  } finally {
    client?.close();
    daemon.stop();
  }
});

test("an expired Pi token is renewed by a window before the daemon fetches", async () => {
  const options = tempOptions();
  writeAnthropicToken(options.authPath, Date.now() - 60_000);
  const fetched = [];
  options.collectFamily = async (family) => {
    fetched.push(family);
    return fragmentFor(family);
  };
  const renewed = [];
  const daemon = await startDaemon(options);
  assert.ok(daemon);
  let client = null;
  try {
    client = await connectDaemon({
      onReport: () => {},
      onEvent: () => {},
      onRenew: async (provider) => {
        renewed.push(provider);
        // Pi renews and saves the token; this stands in for that save.
        writeAnthropicToken(options.authPath, Date.now() + 3_600_000);
      },
      onClose: () => {},
      onError: (error) => assert.fail(error.message),
    }, options);
    client.hello(["claude"]);
    await wait(150);
    assert.deepEqual(renewed, ["anthropic"]);
    assert.deepEqual(fetched, ["claude"]);
  } finally {
    client?.close();
    daemon.stop();
  }
});

test("a family whose token no window renews is not fetched, and the refusal is logged", async () => {
  const options = tempOptions();
  writeAnthropicToken(options.authPath, Date.now() - 60_000);
  const fetched = [];
  options.collectFamily = async (family) => {
    fetched.push(family);
    return fragmentFor(family);
  };
  const daemon = await startDaemon(options);
  assert.ok(daemon);
  let client = null;
  try {
    client = await connectDaemon({
      onReport: () => {},
      onEvent: () => {},
      onRenew: async () => {
        throw new Error("refused");
      },
      onClose: () => {},
      onError: (error) => assert.fail(error.message),
    }, options);
    client.hello(["claude"]);
    await wait(150);
    assert.deepEqual(fetched, []);
    assert.ok(logOf(options).includes("anthropic renewal failed: refused"));
  } finally {
    client?.close();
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

test("a Claude login from Pi is quoted as Pi's own source and keyed as such", async () => {
  const options = tempOptions();
  writeAnthropicToken(options.authPath, Date.now() + 3_600_000);
  const sources = [];
  options.collectFamily = async (family, collectOptions) => {
    sources.push(collectOptions.env.PI_QUOTA_CLAUDE_SOURCE);
    return fragmentFor(family);
  };
  const daemon = await startDaemon(options);
  assert.ok(daemon);
  let client = null;
  try {
    client = await connectDaemon({
      onReport: () => {},
      onEvent: () => {},
      onRenew: async () => assert.fail("the token has not expired"),
      onClose: () => {},
      onError: (error) => assert.fail(error.message),
    }, options);
    client.hello(["claude"]);
    await wait(100);
    assert.deepEqual(sources, ["pi"]);
    const onDisk = JSON.parse(readFileSync(options.path, "utf-8"));
    assert.equal(onDisk.key, "claude-source:pi");
  } finally {
    client?.close();
    daemon.stop();
  }
});

test("a fetch updates only its own family's clock", async () => {
  const options = tempOptions();
  const daemon = await startDaemon(options);
  assert.ok(daemon);
  let client = null;
  try {
    client = await connectDaemon({
      onReport: () => {},
      onEvent: () => {},
      onRenew: async () => {},
      onClose: () => {},
      onError: (error) => assert.fail(error.message),
    }, options);
    client.hello(["codex"]);
    await wait(100);
    const state = JSON.parse(readFileSync(join(dirname(options.path), "refresh-state.json"), "utf-8"));
    assert.deepEqual(Object.keys(state.fetchedAtMs), ["codex"]);
  } finally {
    client?.close();
    daemon.stop();
  }
});

test("a slow family does not hold up the other families", async () => {
  let releaseCodex;
  const codexGate = new Promise((resolve) => { releaseCodex = resolve; });
  const options = tempOptions();
  options.collectFamily = async (family) => {
    if (family === "codex") await codexGate;
    return fragmentFor(family);
  };
  const daemon = await startDaemon(options);
  assert.ok(daemon);
  const reports = [];
  let client = null;
  try {
    client = await connectDaemon({
      onReport: (message) => reports.push(message),
      onEvent: () => {},
      onRenew: async () => {},
      onClose: () => {},
      onError: (error) => assert.fail(error.message),
    }, options);
    client.hello(["claude", "codex"]);
    await wait(100);
    const families = reports.at(-1).report.providers.map((provider) => provider.family);
    assert.deepEqual(families, ["claude"], "claude is broadcast while codex is still being fetched");
    releaseCodex();
    await wait(100);
    assert.deepEqual(reports.at(-1).report.providers.map((provider) => provider.family).sort(), ["claude", "codex"]);
  } finally {
    client?.close();
    daemon.stop();
  }
});
