import { test } from "node:test";
import assert from "node:assert/strict";

import { windowsFromHeaders } from "../src/providers/codex.js";

test("reads Codex's 5h and weekly windows from x-codex headers", () => {
  const now = Date.parse("2026-11-14T02:14:37.000Z");
  const windows = windowsFromHeaders(
    {
      "X-Codex-Primary-Used-Percent": "0",
      "X-Codex-Primary-Reset-At": "1794640477",
      "X-Codex-Secondary-Used-Percent": "100",
      "X-Codex-Secondary-Reset-At": "1794694055",
    },
    now,
  );
  assert.deepEqual(
    windows.map((window) => [window.id, window.usedPercent]),
    [
      ["5h", 0],
      ["weekly", 100],
    ],
  );
});

test("returns no windows when the usage headers are absent", () => {
  assert.deepEqual(windowsFromHeaders({ "content-type": "text/event-stream" }, Date.now()), []);
});
