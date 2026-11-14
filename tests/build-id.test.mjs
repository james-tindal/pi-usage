import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { computeBuildId } from "../src/build-id.js";

test("the build id changes when a source file changes, and not otherwise", () => {
  const dir = mkdtempSync(join(tmpdir(), "build-id-"));
  try {
    mkdirSync(join(dir, "nested"));
    writeFileSync(join(dir, "a.js"), "export const a = 1;\n");
    writeFileSync(join(dir, "nested", "b.js"), "export const b = 2;\n");
    writeFileSync(join(dir, "notes.txt"), "not code\n");
    const before = computeBuildId(dir);
    assert.equal(computeBuildId(dir), before);

    writeFileSync(join(dir, "nested", "b.js"), "export const b = 3;\n");
    assert.notEqual(computeBuildId(dir), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
