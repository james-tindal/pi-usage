import { test } from "node:test";
import assert from "node:assert/strict";

import { windowsFromHeaders } from "../src/providers/claude.js";

test("reads Claude's 5h and weekly windows from unified rate-limit headers", () => {
  const now = Date.parse("2026-11-14T02:01:23.000Z");
  const windows = windowsFromHeaders(
    {
      "anthropic-ratelimit-unified-5h-utilization": "0.27",
      "anthropic-ratelimit-unified-5h-reset": "1794633000",
      "anthropic-ratelimit-unified-7d-utilization": "0.41",
      "anthropic-ratelimit-unified-7d-reset": "1794934800",
    },
    now,
  );
  assert.deepEqual(
    windows.map((window) => [window.id, window.usedPercent, window.resetsAt]),
    [
      ["5h", 27, "2026-11-14T05:10:00.000Z"],
      ["weekly", 41, "2026-11-17T17:00:00.000Z"],
    ],
  );
});

test("returns no windows when the utilization headers are absent", () => {
  assert.deepEqual(windowsFromHeaders({ "content-type": "application/json" }, Date.now()), []);
});
