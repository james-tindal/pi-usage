/**
 * Debug log for the 5h countdown: one line per fetch with the raw server window,
 * the computed `unopened`, and the x/5h the footer would show.
 */

import { appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { jectable } from "#jectable";

const LOG_PATH = join(homedir(), ".pi", "agent", "pi-usage", "5h-countdown.log");
const FIVE_HOURS = 18_000;
const TOLERANCE_SECONDS = 60;
const FLAG = "UNUSED WINDOW TREATED AS STARTED";

/** The footer's countdown text: unopened shows the full window, otherwise time to reset. */
function resultText(window) {
  const countdown = window.unopened ? (window.windowSeconds ?? FIVE_HOURS) : window.resetsInSec;
  if (countdown === null || countdown === undefined) return "?/5h";
  if (countdown >= 3_600) return `${Math.floor(countdown / 3_600)}/5h`;
  if (countdown >= 60) return `${Math.floor(countdown / 60)}m/5h`;
  return `${Math.max(0, Math.floor(countdown))}s/5h`;
}

/**
 * @param {string} family
 * @param {unknown} raw  The 5h window exactly as the server sent it.
 * @param {import("./model.js").QuotaWindow & { unopened?: boolean }} window
 */
export const logCountdown = jectable("logCountdown", (family, raw, window) => {
  const unusedButStarted =
    window.usedPercent === 0 &&
    window.unopened !== true &&
    window.resetsInSec !== null &&
    Math.abs(window.resetsInSec - FIVE_HOURS) <= TOLERANCE_SECONDS;
  const entry = {
    raw,
    usedPercent: window.usedPercent,
    unopened: window.unopened ?? false,
    resetsAt: window.resetsAt,
    resetsInSec: window.resetsInSec,
    windowSeconds: window.windowSeconds ?? null,
    result: resultText(window),
    ...(unusedButStarted ? { flag: FLAG } : {}),
  };
  appendFileSync(LOG_PATH, `${new Date().toISOString()} ${family} ${JSON.stringify(entry)}\n`);
});
