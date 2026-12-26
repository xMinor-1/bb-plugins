import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { SHOW_TITLE_MIN_WIDTH, compactChips, segmentTooltip, shouldShowSegmentTitle, type SummaryLabels } from "../src/summary.ts";

function pluralRu(n: number, forms: [string, string, string]): string {
  const abs = Math.abs(n) % 100;
  const last = abs % 10;
  if (abs > 10 && abs < 20) return forms[2];
  if (last > 1 && last < 5) return forms[1];
  if (last === 1) return forms[0];
  return forms[2];
}

const enLabels: SummaryLabels = {
  chipsAttention: (n) => `${n} failing`,
  chipsRunning: (n) => `${n} running`,
  chipsActive: (n) => `${n} on`,
  chipsWatching: (n) => `${n} watching`,
};

const ruLabels: SummaryLabels = {
  chipsAttention: (n) => `${n} ${pluralRu(n, ["сбой", "сбоя", "сбоев"])}`,
  chipsRunning: (n) => `${n} ${n === 1 ? "идёт" : "идут"}`,
  chipsActive: (n) => `${n} ${pluralRu(n, ["включена", "включены", "включено"])}`,
  chipsWatching: (n) => `${n} ${pluralRu(n, ["наблюдение", "наблюдения", "наблюдений"])}`,
};

describe("compactChips", () => {
  it("returns all four chips in priority order and omits paused", () => {
    const chips = compactChips({ attention: 2, running: 1, active: 4, watching: 3, paused: 5 }, enLabels);
    assert.deepEqual(chips, [
      { key: "attention", count: 2, tone: "critical", label: "2 failing" },
      { key: "running", count: 1, tone: "running", label: "1 running" },
      { key: "active", count: 4, tone: "neutral", label: "4 on" },
      { key: "watching", count: 3, tone: "watch", label: "3 watching" },
    ]);
  });

  it("always keeps the active chip when all counts are zero", () => {
    const chips = compactChips({ attention: 0, running: 0, active: 0, watching: 0, paused: 3 }, ruLabels);
    assert.deepEqual(chips, [{ key: "active", count: 0, tone: "neutral", label: "0 включено" }]);
  });
});

describe("segmentTooltip", () => {
  const messagesSource = readFileSync(new URL("../src/messages.ts", import.meta.url), "utf8");
  const [enSource, ruSource] = messagesSource.split("defineMessages(en, {");
  const readQuoted = (section: string, key: string) => section.match(new RegExp(`\\n  ${key}: "([^"]+)"`))?.[1];

  it("builds tooltips without middle dots in English and Russian", () => {
    const enTitle = readQuoted(enSource, "menuTitle");
    const ruTitle = readQuoted(ruSource, "menuTitle");
    assert.equal(enTitle, "Automations");
    assert.equal(ruTitle, "Автоматизации");

    const counts = { attention: 2, running: 1, active: 4, watching: 1, paused: 3 };
    const enTip = segmentTooltip(enTitle, counts, enLabels, "Ctrl+Alt+M");
    const ruTip = segmentTooltip(ruTitle, counts, ruLabels, "Ctrl+Alt+M");
    assert.equal(enTip, "Automations: 2 failing, 1 running, 4 on, 1 watching (Ctrl+Alt+M)");
    assert.equal(ruTip, "Автоматизации: 2 сбоя, 1 идёт, 4 включены, 1 наблюдение (Ctrl+Alt+M)");
    assert.ok(!enTip.includes("\u00b7"));
    assert.ok(!ruTip.includes("\u00b7"));
  });

  it("falls back to title and shortcut while loading", () => {
    assert.equal(segmentTooltip("Automations", null, enLabels, "⌥⌘M"), "Automations (⌥⌘M)");
  });
});

describe("shouldShowSegmentTitle", () => {
  it("hides the title below SHOW_TITLE_MIN_WIDTH when overview is loaded", () => {
    assert.equal(SHOW_TITLE_MIN_WIDTH, 680);
    assert.equal(shouldShowSegmentTitle(679, true), false);
    assert.equal(shouldShowSegmentTitle(420, true), false);
  });

  it("shows the title at or above SHOW_TITLE_MIN_WIDTH, before load, or without observer data", () => {
    assert.equal(shouldShowSegmentTitle(680, true), true);
    assert.equal(shouldShowSegmentTitle(900, true), true);
    assert.equal(shouldShowSegmentTitle(420, false), true);
    assert.equal(shouldShowSegmentTitle(null, true), true);
  });
});

describe("app.tsx static checks", () => {
  const appSource = readFileSync(new URL("../app.tsx", import.meta.url), "utf8");
  const summarySource = readFileSync(new URL("../src/summary.ts", import.meta.url), "utf8");
  const messagesSource = readFileSync(new URL("../src/messages.ts", import.meta.url), "utf8");

  it("uses only allowed static bb icon names and includes Eye and AlertTriangle", () => {
    const allowed = new Set([
      "AlertTriangle",
      "Eye",
      "ChevronUp",
      "ChevronDown",
      "ToolCase",
      "Play",
      "MessageSquare",
      "Trash2",
      "ArrowTurnBackward",
      "CircleX",
      "Plus",
      "Repeat",
      "LayoutList",
    ]);
    const names = [...appSource.matchAll(/<Icon\s+name="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(names.includes("Eye"), "Eye icon should be used");
    assert.ok(names.includes("AlertTriangle"), "AlertTriangle icon should be used");
    for (const name of names) {
      assert.ok(allowed.has(name), `unexpected icon name: ${name}`);
    }
  });

  it("contains no middle dot characters", () => {
    assert.ok(!appSource.includes("\u00b7"), "app.tsx contains U+00B7");
    assert.ok(!summarySource.includes("\u00b7"), "src/summary.ts contains U+00B7");
    assert.ok(!messagesSource.includes("\u00b7"), "src/messages.ts contains U+00B7");
  });

  it("does not value-import from ./server", () => {
    const serverImports = [...appSource.matchAll(/^import\s+(?!type\b)[^;]*?from\s+["']\.\/server["'];?$/gm)];
    assert.deepEqual(serverImports, []);
  });
});
