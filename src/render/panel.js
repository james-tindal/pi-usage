/**
 * Shared renderers: a compact single line for status bars and a boxed panel for
 * terminals and TUI widgets.
 *
 * Both take a `Paint` function so the terminal can use ANSI while the Pi TUI
 * can paint through its own theme.
 */

import { bar, percentText, ringGlyph, thresholdKey } from "./theme.js";
import { errorCaption, errorKind } from "../providers/error-kind.js";
import { humanDuration, humanReset, selectPrimaryWindow } from "../model.js";

const FAMILY_SHORT = {
  claude: "C",
  codex: "X",
  antigravity: "A",
  "opencode-go": "G",
  mistral: "M",
  devin: "D",
  "github-actions": "GH",
};

const FAMILY_TITLE = {
  claude: "Claude (Pi)",
  codex: "Codex (Pi)",
  antigravity: "Antigravity (Pi)",
  "opencode-go": "OpenCode Go (Pi)",
  mistral: "Mistral (Pi)",
  devin: "Devin (Pi)",
  "github-actions": "GitHub Actions",
};

const MIN_WIDTH = 52;
const MAX_WIDTH = 104;
const NOTE_MAX = 44;
/** Visible width reserved by `│ ` + ` │` on box content lines. */
const BOX_PADDING = 4;

/**
 * The window that represents a provider at a glance: the shortest one, so a
 * status line answers "can I keep working right now".
 *
 * @param {import("../model.js").QuotaResult} provider
 * @returns {import("../model.js").QuotaWindow | null}
 */
export function headlineWindow(provider) {
  return selectPrimaryWindow(provider.windows ?? []);
}

/** @param {string} kind @returns {string} */
function statusGlyphForKind(kind) {
  switch (kind) {
    case "transient":
      return "~";
    case "throttle":
      return "…";
    case "expired":
    case "auth":
      return "!";
    case "missing":
      return "·";
    default:
      return "?";
  }
}

/** @param {string} kind @returns {string} */
function statusPaintKeyForKind(kind) {
  if (kind === "transient" || kind === "throttle") return "warn";
  if (kind === "missing") return "dim";
  if (kind === "unknown") return "unknown";
  return "danger";
}

/**
 * Keep the first result per family.
 *
 * The compact surfaces answer "how much have I burned" at a glance; a family
 * with fourteen accounts would otherwise repeat its glyph fourteen times. The
 * full panel is the one place that lists every account.
 *
 * @param {import("../model.js").QuotaResult[]} providers
 * @returns {import("../model.js").QuotaResult[]}
 */
export function firstPerFamily(providers) {
  const seen = new Set();
  /** @type {import("../model.js").QuotaResult[]} */
  const out = [];
  for (const provider of providers ?? []) {
    if (!provider || seen.has(provider.family)) continue;
    seen.add(provider.family);
    out.push(provider);
  }
  return out;
}

/**
 * Compact status-line text, e.g. `C ●  78%  ·  X ◑  44%  ·  A ○   8%  ·  G ! n/a`.
 *
 * @param {import("../model.js").QuotaResult[]} providers
 * @param {import("./theme.js").Paint} paint
 * @returns {string}
 */
export function renderStatusLine(providers, paint) {
  const active = firstPerFamily(providers).filter((provider) => !provider.notConfigured);
  if (active.length === 0) return paint("dim", "quota: no configured providers");

  const parts = [];
  for (const provider of active) {
    const short = FAMILY_SHORT[provider.family] ?? provider.family.slice(0, 1).toUpperCase();
    const window = headlineWindow(provider);
    const remaining = window?.remainingPercent ?? null;

    if (!provider.ok) {
      const kind = errorKind(provider.error);
      parts.push(paint(statusPaintKeyForKind(kind), `${short} ${statusGlyphForKind(kind)} ${errorCaption(provider.error)}`));
      continue;
    }

    if (remaining === null) {
      parts.push(paint("unknown", `${short} ? n/a`));
      continue;
    }

    parts.push(paint(thresholdKey(remaining), `${short} ${ringGlyph(remaining)} ${`${Math.round(remaining)}%`.padStart(4)}`));
  }
  return parts.join(paint("dim", "  ·  "));
}

const SGR = /\u001b\[[0-9;]*m/y;
const SGR_RESET = "\u001b[0m";

/**
 * Truncate text to a visible width, appending an ellipsis when cut.
 *
 * Painted rows carry ANSI colour sequences, which take no columns: they are
 * copied whole and never counted, so a coloured row is cut at the same column
 * as a plain one and never inside a sequence. A cut that leaves a colour open
 * closes it after the ellipsis.
 *
 * @param {string} text
 * @param {number} width
 * @returns {string}
 */
export function clip(text, width) {
  if (visibleLength(text) <= width) return text;
  const limit = Math.max(0, width - 1);
  let out = "";
  let seen = 0;
  let open = false;
  let index = 0;
  while (index < text.length && seen < limit) {
    SGR.lastIndex = index;
    const sequence = SGR.exec(text);
    if (sequence) {
      out += sequence[0];
      open = sequence[0] !== SGR_RESET;
      index += sequence[0].length;
      continue;
    }
    out += text[index];
    index += 1;
    seen += 1;
  }
  // Trailing spaces before the ellipsis read as a gap, as the plain cut trimmed them.
  out = out.replace(/ +((?:\u001b\[[0-9;]*m)*)$/, "$1");
  return `${out}…${open ? SGR_RESET : ""}`;
}

/**
 * Wrap plain text on word boundaries.
 *
 * @param {string} text
 * @param {number} width
 * @returns {string[]}
 */
function wrapPlain(text, width) {
  const words = String(text).split(/\s+/).filter(Boolean);
  /** @type {string[]} */
  const lines = [];
  let current = "";
  for (const word of words) {
    const candidate = current === "" ? word : `${current} ${word}`;
    if (candidate.length <= width) {
      current = candidate;
      continue;
    }
    if (current !== "") lines.push(current);
    current = word.length > width ? clip(word, width) : word;
  }
  if (current !== "") lines.push(current);
  return lines.length > 0 ? lines : [""];
}

/**
 * The slot label of an account: "#1" for the base auth.json entry, "#<slot>"
 * for a sibling ("#2", "#1-api"). The engine sets `slot`; a report cached
 * without it falls back to an account that already is a slot label, and a
 * report cached while the base was unlabelled says "" for it.
 *
 * @param {import("../model.js").QuotaResult} provider
 * @returns {string}
 */
function slotLabel(provider) {
  // Keys merged into one row (Mistral keys of one organisation) list every slot.
  if (Array.isArray(provider.sharedSlots) && provider.sharedSlots.length > 1) {
    return provider.sharedSlots.map((slot) => (typeof slot === "string" && slot !== "" ? `#${slot}` : "#1")).join(" · ");
  }
  if (typeof provider.slot === "string" && provider.slot !== "") return `#${provider.slot}`;
  if (provider.slot === null || provider.slot === "") return "#1";
  const account = typeof provider.account === "string" ? provider.account : "";
  return /^#[0-9][\w-]*$/.test(account) ? account : "#1";
}

/**
 * Per-provider detail lines, without box decoration.
 *
 * @param {import("../model.js").QuotaResult} provider
 * @param {import("./theme.js").Paint} paint
 * @param {number} contentWidth
 * @param {{ title?: string | null, accountInTitle?: boolean }} [options]
 * @returns {string[]}
 */
export function renderProviderLines(provider, paint, contentWidth = MAX_WIDTH, options = {}) {
  const title = options.title ?? FAMILY_TITLE[provider.family] ?? provider.label;
  /** @type {string[]} */
  const lines = [];

  // A multi-account family puts "#<slot>" in the title, so repeating it in the
  // meta line would print the same label twice on one row.
  // A lone account is the family: its "#1" would say nothing.
  const accountText = provider.account === "#1" ? "" : provider.account || "";
  const meta = options.accountInTitle || accountText === "" ? [] : [accountText];
  if (provider.plan) meta.push(`plan ${provider.plan}`);
  // Claude has two stores, and a broken one is the first thing to rule out when
  // the percentage looks wrong, so the panel names the store it actually read.
  if (provider.sourceKind === "claude-code") meta.push("Claude Code CLI");
  if (provider.expiresInMin !== null && provider.expiresInMin <= 120) {
    meta.push(provider.expiresInMin < 0 ? "token EXPIRED" : `token ${provider.expiresInMin}m`);
  }
  lines.push(
    meta.length === 0
      ? clip(paint("bold", title), contentWidth)
      : clip(`${paint("bold", title)} ${paint("dim", `· ${meta.join(" · ")}`)}`, contentWidth),
  );

  if (!provider.ok) {
    const wrapped = wrapPlain(provider.error ?? "unavailable", contentWidth - 6);
    lines.push(`  ${paint("danger", "!")} ${paint("warning", wrapped[0])}`);
    for (const extra of wrapped.slice(1)) lines.push(`    ${paint("warning", extra)}`);
    for (const window of provider.windows ?? []) {
      lines.push(`  ${paint("dim", window.label)} ${renderWindow(window, paint, contentWidth)}`);
    }
    return lines;
  }

  if ((provider.windows ?? []).length === 0) {
    // A provider that answered but cannot show windows says why in its note.
    if (provider.note) lines.push(`  ${paint("warning", `~ ${clip(provider.note, contentWidth - 4)}`)}`);
    lines.push(`  ${paint("dim", "no rate-limit windows reported")}`);
    return lines;
  }

  const labelWidth = Math.max(...provider.windows.map((window) => window.label.length));
  for (const window of provider.windows) {
    lines.push(`  ${paint("dim", window.label.padEnd(labelWidth))}  ${renderWindow(window, paint, contentWidth)}`);
  }
  return lines;
}

/**
 * @param {import("../model.js").QuotaWindow} window
 * @param {import("./theme.js").Paint} paint
 * @param {number} contentWidth
 * @returns {string}
 */
function renderWindow(window, paint, contentWidth) {
  if (window.remainingPercent === null) {
    return paint("dim", clip(window.note ?? "no percentage reported", NOTE_MAX));
  }
  const key = thresholdKey(window.remainingPercent);
  const parts = [
    paint(key, ringGlyph(window.remainingPercent)),
    paint(key, bar(window.remainingPercent)),
    paint(key, percentText(window.remainingPercent)),
    paint("dim", "left"),
  ];
  if (window.resetsInSec !== null) {
    parts.push(paint("dim", `· ${humanReset(window.resetsInSec)}`));
  }
  if (window.note) {
    parts.push(paint("dim", `· ${clip(window.note, NOTE_MAX)}`));
  }
  return clip(parts.join(" "), contentWidth);
}

/**
 * Compact five-row quota widget, aligned against the terminal's right edge.
 *
 * @param {import("../model.js").QuotaResult[]} providers
 * @param {import("./theme.js").Paint} paint
 * @param {number} [totalWidth]
 * @returns {string[]}
 */
export function renderBoxWidget(providers, paint, totalWidth = typeof process?.stdout?.columns === "number" ? process.stdout.columns : 80) {
  const isFiveHour = (window) =>
    window?.id === "5h" || /5h|session|hour/i.test(`${window?.id ?? ""} ${window?.label ?? ""}`) ||
    (typeof window?.windowSeconds === "number" && window.windowSeconds <= 6 * 3600);
  const providerFor = (family) => providers.find((provider) => provider.family === family);
  const windowFor = (family, match = isFiveHour) => {
    const provider = providerFor(family);
    return { provider, window: provider?.windows?.find(match) ?? null };
  };
  const usedOf = (win) => {
    if (!win) return null;
    if (typeof win.usedPercent === "number" && Number.isFinite(win.usedPercent)) return win.usedPercent;
    if (typeof win.remainingPercent === "number" && Number.isFinite(win.remainingPercent)) return 100 - win.remainingPercent;
    return null;
  };
  const rows = [
    { label: "Claude: ", ...windowFor("claude") },
    { label: "Codex:  ", ...windowFor("codex") },
    { label: "Agy:    ", ...windowFor("antigravity", (window) => window.id === "gemini-5h" || (/gemini/i.test(window.id) && isFiveHour(window))) },
    { label: "Agy C/G:", ...windowFor("antigravity", (window) => window.id === "claude-gpt-5h" || (/(claude|gpt|3p)/i.test(window.id) && isFiveHour(window))) },
    { label: "OP-Go:  ", ...windowFor("opencode-go") },
  ];
  // Mistral joins the compact widget only when it is configured, so a user
  // without it never sees a permanent "not configured" row.
  if (providerFor("mistral") && providerFor("mistral").notConfigured !== true) {
    rows.push({ label: "Mistral:", ...windowFor("mistral", (window) => window.id === "vibe") });
  }
  if (providerFor("devin") && providerFor("devin").notConfigured !== true) {
    rows.push({ label: "Devin:  ", ...windowFor("devin", (window) => window.id === "daily") });
  }
  if (providerFor("github-actions")) {
    rows.push({ label: "GH Actions:", ...windowFor("github-actions", (window) => window.id === "monthly") });
  }

  const content = rows.map(({ label, provider, window }) => {
    const name = paint("bold", label);
    if (!provider || !provider.ok) {
      const error = provider ? errorCaption(provider.error) : "not configured";
      return { left: `${name} ${paint("danger", `! ${error}`)}`, right: "" };
    }
    const used = usedOf(window);
    let mid = paint("unknown", "? n/a");
    if (used !== null) {
      const rem = Math.max(0, 100 - used);
      const key = thresholdKey(rem);
      mid = `${paint(key, ringGlyph(rem))} ${paint(key, `${Math.round(used)}%`.padStart(4))}`;
    }
    const effectiveResetsInSec =
      window?.resetsInSec ??
      (used === 0 && typeof window?.windowSeconds === "number" && window.windowSeconds > 0
        ? window.windowSeconds
        : null);
    return {
      left: `${name} ${mid}`,
      right: paint("dim", `R:${humanDuration(effectiveResetsInSec)}`),
    };
  });
  const innerWidth = Math.max(25, ...content.map(({ left, right }) => visibleLength(left) + (right ? 2 + visibleLength(right) : 0)));
  const box = [
    paint("accent", `╭─ Quota ${"─".repeat(Math.max(0, innerWidth - 6))}╮`),
    ...content.map(({ left, right }) => {
      const padding = right
        ? " ".repeat(Math.max(1, innerWidth - visibleLength(left) - visibleLength(right)))
        : " ".repeat(Math.max(0, innerWidth - visibleLength(left)));
      return `${paint("accent", "│")} ${left}${padding}${right} ${paint("accent", "│")}`;
    }),
    paint("accent", `╰${"─".repeat(innerWidth + 2)}╯`),
  ];
  return box.map((line) => `${" ".repeat(Math.max(0, totalWidth - visibleLength(line)))}${line}`);
}

export function renderPanel(providers, paint, meta = {}) {
  const terminalWidth = typeof process?.stdout?.columns === "number" ? process.stdout.columns : MAX_WIDTH;
  const hardMax = Math.max(MIN_WIDTH, Math.min(meta.maxWidth ?? MAX_WIDTH, terminalWidth - 2, MAX_WIDTH));

  // A family with several accounts gets one row per account, and the row title
  // carries the account label ("OpenCode Go (Pi) #2") so the list stays scannable.
  /** @type {Map<string, number>} */
  const familyCounts = new Map();
  for (const provider of providers ?? []) {
    familyCounts.set(provider.family, (familyCounts.get(provider.family) ?? 0) + 1);
  }
  /** @param {import("../model.js").QuotaResult} provider */
  const accountTitle = (provider) => {
    // A row that merged several keys (Mistral keys of one organisation) names
    // them even when it is the family's only row: the title is the one place
    // that says two keys are behind one budget.
    const merged = Array.isArray(provider.sharedSlots) && provider.sharedSlots.length > 1;
    if (!merged && (familyCounts.get(provider.family) ?? 0) <= 1) return null;
    return `${FAMILY_TITLE[provider.family] ?? provider.label} ${slotLabel(provider)}`;
  };

  // Render once at the hard maximum, then settle on the natural width of the
  // content so long degradation messages cannot stretch every other row.
  const firstPass = providers.flatMap((provider) =>
    renderProviderLines(provider, paint, hardMax - BOX_PADDING, {
      title: accountTitle(provider),
      accountInTitle: accountTitle(provider) !== null,
    }),
  );
  const natural = Math.max(...firstPass.map((line) => visibleLength(line)), MIN_WIDTH - BOX_PADDING);
  const contentWidth = Math.max(MIN_WIDTH - BOX_PADDING, Math.min(natural, hardMax - BOX_PADDING));

  /** @type {string[]} */
  const out = [];
  const title = " pi quota ";
  // Top border: "╭─" + title + dashes + "╮" must equal the content lines' width.
  out.push(paint("accent", `╭─${title}${"─".repeat(Math.max(0, contentWidth - 9))}╮`));

  for (const provider of providers) {
    const title = accountTitle(provider);
    for (const line of renderProviderLines(provider, paint, contentWidth, { title, accountInTitle: title !== null })) {
      out.push(`${paint("accent", "│")} ${padVisible(clip(line, contentWidth), contentWidth)} ${paint("accent", "│")}`);
    }
  }

  out.push(paint("accent", `├${"─".repeat(contentWidth + 2)}┤`));
  const footer = `read-only · ${meta.generatedAt ?? ""}`.trim();
  out.push(`${paint("accent", "│")} ${padVisible(clip(paint("dim", footer), contentWidth), contentWidth)} ${paint("accent", "│")}`);
  for (const warning of meta.warnings ?? []) {
    for (const piece of wrapPlain(warning, contentWidth - 7)) {
      out.push(
        `${paint("accent", "│")} ${padVisible(clip(paint("warn", `warn: ${piece}`), contentWidth), contentWidth)} ${paint("accent", "│")}`,
      );
    }
  }
  out.push(paint("accent", `╰${"─".repeat(contentWidth + 2)}╯`));
  return out;
}

/**
 * Length of a string ignoring ANSI SGR sequences.
 *
 * @param {string} text
 * @returns {number}
 */
export function visibleLength(text) {
  return text.replace(/\u001b\[[0-9;]*m/g, "").length;
}

/**
 * Pad to a visible width while preserving embedded ANSI sequences.
 *
 * @param {string} text
 * @param {number} width
 * @returns {string}
 */
export function padVisible(text, width) {
  const missing = width - visibleLength(text);
  return missing > 0 ? text + " ".repeat(missing) : text;
}

/**
 * One-line-per-provider summary used when `--compact` is requested.
 *
 * @param {import("../model.js").QuotaResult[]} providers
 * @param {import("./theme.js").Paint} paint
 * @returns {string[]}
 */
export function renderCompact(providers, paint) {
  return firstPerFamily(providers).map((provider) => {
    const window = headlineWindow(provider);
    const remaining = window?.remainingPercent ?? null;
    const key = provider.ok ? thresholdKey(remaining) : "unknown";
    let status;
    if (!provider.ok) {
      status = `! ${provider.error}`;
    } else if (remaining === null) {
      status = "no percentage reported";
    } else {
      const reset = window?.resetsInSec !== null && window ? ` · ${humanReset(window.resetsInSec)}` : "";
      status = `${ringGlyph(remaining)} ${Math.round(remaining)}% left${reset}`;
    }
    return `${paint("bold", provider.label.padEnd(20))} ${paint(key, status)}`;
  });
}

export { clip as truncateVisibleText, wrapPlain as wrapVisibleText };
