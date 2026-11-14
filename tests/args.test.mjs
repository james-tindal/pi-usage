/**
 * CLI argument parsing.
 *
 * Two defects hid here for a while, and both were silent:
 *
 *   1. `parsed.unknown` was filled but never read, so `piquota --stauts` ran a
 *      normal report instead of complaining — a typo looked like a no-op.
 *   2. The CLI rebuilt its positional list by filtering the raw argv for "does not
 *      start with a dash", which also kept the *values* of value flags: `--ttl 300`
 *      made `300` a family name.
 *
 * Neither surfaced in a normal run, which is exactly why they are pinned here.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { parseArgs } from "../src/cli/args.js";
import { FAMILIES, enabledFamilies } from "../src/engine.js";
import { resolveFamilies } from "../src/cli/explain.js";

const CLI = fileURLToPath(new URL("../bin/piquota.js", import.meta.url));

test("own value flags are consumed with their value", () => {
  const ttl = parseArgs(["--ttl", "300", "--compact"]);
  assert.equal(ttl.ttlMs, 300_000);
  assert.deepEqual(ttl.positionals, []);
  assert.deepEqual(ttl.unknown, []);
  assert.equal(ttl.compact, true);

  const timeout = parseArgs(["--timeout", "5000"]);
  assert.equal(timeout.timeoutMs, 5000);
  assert.deepEqual(timeout.positionals, []);
  assert.deepEqual(timeout.unknown, []);
});

test("a non-numeric value for an own flag is reported, never silently dropped", () => {
  const parsed = parseArgs(["--ttl", "abc"]);
  assert.deepEqual(parsed.positionals, []);
  assert.deepEqual(parsed.unknown, ["--ttl", "abc"]);
  assert.equal(parsed.ttlMs, 60_000, "the default is kept when the value is unusable");
});

test("--rebuild-totals is an owned boolean flag, not a typo", () => {
  const parsed = parseArgs(["stats", "--rebuild-totals"]);
  assert.deepEqual(parsed.positionals, ["stats"]);
  assert.deepEqual(parsed.unknown, []);
  assert.equal(parsed.rebuildTotals, true);
  assert.equal(parseArgs(["stats"]).rebuildTotals, false);
});

test("--rebuild-totals is refused outside \`piquota stats\`", () => {
  // The flag repairs the token-history rollup and reads nothing else, so it must
  // not silently stand in for the command the user asked for.
  for (const argv of [["--rebuild-totals"], ["claude", "--rebuild-totals"], ["omarchy", "--rebuild-totals"]]) {
    const run = spawnSync(process.execPath, [CLI, ...argv], { encoding: "utf-8", timeout: 30_000 });
    assert.equal(run.status, 2, `argv ${argv.join(" ")}: ${run.stderr}`);
    assert.match(run.stderr, /--rebuild-totals only works with .piquota stats./);
  }
});

test("--month is an owned stats value flag with a real YYYY-MM", () => {
  const parsed = parseArgs(["stats", "--month", "2026-11"]);
  assert.equal(parsed.month, "2026-11");
  assert.deepEqual(parsed.positionals, ["stats"], "the value is not a family name");
  assert.deepEqual(parsed.unknown, []);
  assert.equal(parseArgs(["stats"]).month, null);

  for (const value of ["2026-13", "2026-1", "not-a-month"]) {
    const invalid = parseArgs(["stats", "--month", value]);
    assert.equal(invalid.month, null);
    assert.deepEqual(invalid.unknown, ["--month", value]);
  }
  assert.deepEqual(parseArgs(["stats", "--month"]).unknown, ["--month"]);
});

test("--month is refused outside `piquota stats`", () => {
  for (const argv of [["--month", "2026-11"], ["claude", "--month", "2026-11"], ["omarchy", "--month", "2026-11"]]) {
    const run = spawnSync(process.execPath, [CLI, ...argv], {
      encoding: "utf-8",
      timeout: 30_000,
      env: { ...process.env, PI_CODING_AGENT_DIR: "/tmp/nonexistent-agent" },
    });
    assert.equal(run.status, 2, `argv ${argv.join(" ")}: ${run.stderr}`);
    assert.match(run.stderr, /--month only works with .piquota stats./);
  }
});

test("subcommand value flags stay out of both positionals and unknown", () => {
  const auth = parseArgs(["auth", "opencode", "--wait", "180"]);
  assert.deepEqual(auth.positionals, ["auth", "opencode"]);
  assert.deepEqual(auth.unknown, [], "a subcommand flag is not a typo");
});

test("subcommand booleans stay out of unknown", () => {
  for (const argv of [
    ["claude", "--no-refresh"],
    ["auth", "opencode", "--paste"],
    ["auth", "opencode", "--no-browser"],
  ]) {
    const parsed = parseArgs(argv);
    assert.deepEqual(parsed.unknown, [], `argv ${argv.join(" ")}`);
  }
});

test("a subcommand value flag without a usable value is reported", () => {
  assert.deepEqual(parseArgs(["auth", "opencode", "--wait"]).unknown, ["--wait"]);
  assert.deepEqual(parseArgs(["auth", "opencode", "--wait", "--no-browser"]).unknown, ["--wait"]);
});

test("--box enables the compact box widget", () => {
  const args = parseArgs(["--box"]);
  assert.equal(args.box, true);
  assert.deepEqual(args.unknown, []);
});

test("a genuinely unknown flag is collected for the caller to reject", () => {
  assert.deepEqual(parseArgs(["--banana"]).unknown, ["--banana"]);
  assert.deepEqual(parseArgs(["--stauts"]).unknown, ["--stauts"]);
  assert.deepEqual(parseArgs(["-x"]).unknown, ["-x"]);
});

test("the two flags that once parsed and did nothing are gone", () => {
  // They were accepted and ignored, which made them look supported.
  assert.deepEqual(parseArgs(["--no-pi"]).unknown, ["--no-pi"]);
  assert.deepEqual(parseArgs(["--show-email"]).unknown, ["--show-email"]);
});

test("real families still resolve, and an unknown positional is not a family", () => {
  const parsed = parseArgs(["claude", "codex", "--status"]);
  assert.deepEqual(parsed.positionals, ["claude", "codex"]);
  assert.deepEqual(parsed.unknown, []);
});

test("GitHub Actions positional aliases resolve to one explicit family", () => {
  for (const alias of ["github-actions", "gh", "actions"]) {
    assert.deepEqual(resolveFamilies([alias]), { families: ["github-actions"], unknown: [], explicit: true });
  }
  assert.deepEqual(resolveFamilies(["gh", "actions"]).families, ["github-actions"]);
});

test("enabledFamilies keeps the default set stable and adds GitHub Actions only by consent", () => {
  assert.deepEqual(enabledFamilies({ env: {} }), ["claude", "codex", "antigravity", "opencode-go", "mistral", "devin"]);
  assert.deepEqual(enabledFamilies({ env: { PI_QUOTA_GITHUB_ACTIONS: "true" } }), FAMILIES);
  const explicit = resolveFamilies(["github-actions"]);
  assert.deepEqual(enabledFamilies({ env: {}, requested: [...explicit.families], explicit: explicit.explicit }), ["github-actions"]);
});

/**
 * @param {string[]} argv
 * @returns {{ status: number, stdout: string, stderr: string }}
 */
function runCli(argv) {
  const result = spawnSync(process.execPath, [CLI, ...argv], { encoding: "utf-8", timeout: 60_000 });
  return { status: result.status ?? -1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

test("the CLI rejects an unknown flag instead of running anyway", () => {
  const result = runCli(["auth", "status", "--stauts"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unknown flag: --stauts/);
  assert.equal(result.stdout.includes("Credential sources"), false, "the status report must not run after a rejected flag");
});

test("a value flag no longer turns its value into a family name", () => {
  const result = runCli(["auth", "status", "--ttl", "300"]);
  assert.equal(result.status, 0, `stderr was: ${result.stderr}`);
  assert.equal(result.stderr.includes("unknown argument: 300"), false);
  assert.match(result.stdout, /Credential sources/);
});

test("a valid report still exits zero and prints one line", () => {
  const result = runCli(["auth", "status"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Credential sources/);
});

test("the panel is plain text when stdout is not a terminal, under NO_COLOR and with --no-color", () => {
  // An empty store and a throwaway home: no credential, so no request is made.
  const home = mkdtempSync(join(tmpdir(), "pi-quota-color-"));
  const auth = join(home, "auth.json");
  writeFileSync(auth, "{}");
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CACHE_HOME: join(home, "cache"),
    XDG_STATE_HOME: join(home, "state"),
    XDG_CONFIG_HOME: join(home, "config"),
    PI_QUOTA_AUTH_PATH: auth,
    PI_QUOTA_CLAUDE_CODE_CREDENTIALS: join(home, "none.json"),
    PI_CODING_AGENT_DIR: join(home, "agent"),
    PI_QUOTA_LOCAL_STATS: "0",
  };
  for (const [extra, argv] of [[{}, []], [{ NO_COLOR: "1" }, []], [{}, ["--no-color"]]]) {
    const run = spawnSync(process.execPath, [CLI, "--no-cache", ...argv], { encoding: "utf-8", timeout: 30_000, env: { ...env, ...extra } });
    assert.match(run.stdout, /pi quota/, run.stderr);
    assert.doesNotMatch(run.stdout, /\u001b\[/, "a pipe gets no colour sequences: " + JSON.stringify(extra) + " " + argv.join(" "));
  }
});
