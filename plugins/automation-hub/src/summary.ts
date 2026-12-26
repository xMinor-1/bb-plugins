// Pure helpers for the compact summary chips in the chat context bar.
// Kept free of server and React imports so Node tests can import it directly.

export type SummaryCounts = {
  active: number;
  watching: number;
  paused: number;
  attention: number;
  running: number;
};

export type CompactChip = {
  key: "attention" | "running" | "active" | "watching";
  count: number;
  tone: "neutral" | "critical" | "watch" | "running";
  label: string;
};

export type SummaryLabels = {
  chipsAttention(n: number): string;
  chipsRunning(n: number): string;
  chipsActive(n: number): string;
  chipsWatching(n: number): string;
};

export const SHOW_TITLE_MIN_WIDTH = 680;

export function shouldShowSegmentTitle(containerWidth: number | null, hasOverview: boolean): boolean {
  if (!hasOverview || containerWidth === null) return true;
  return containerWidth >= SHOW_TITLE_MIN_WIDTH;
}

export function compactChips(c: SummaryCounts, t: SummaryLabels): CompactChip[] {
  const chips: CompactChip[] = [];
  if (c.attention > 0) {
    chips.push({ key: "attention", count: c.attention, tone: "critical", label: t.chipsAttention(c.attention) });
  }
  if (c.running > 0) {
    chips.push({ key: "running", count: c.running, tone: "running", label: t.chipsRunning(c.running) });
  }
  chips.push({ key: "active", count: c.active, tone: "neutral", label: t.chipsActive(c.active) });
  if (c.watching > 0) {
    chips.push({ key: "watching", count: c.watching, tone: "watch", label: t.chipsWatching(c.watching) });
  }
  return chips;
}

export function segmentTooltip(title: string, c: SummaryCounts | null, t: SummaryLabels, shortcut: string): string {
  if (c === null) return `${title} (${shortcut})`;
  const parts = compactChips(c, t).map((item) => item.label);
  return `${title}: ${parts.join(", ")} (${shortcut})`;
}
