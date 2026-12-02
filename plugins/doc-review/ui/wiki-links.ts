// Obsidian-style wikilinks in Markdown. The renderer still receives Markdown,
// so the visible link remains a native, keyboard-accessible anchor.

export const WIKI_HREF_PREFIX = "#doc-review-wiki=";

export interface WikiTarget {
  /** Note path only: no alias or heading. */
  target: string;
  heading: string | null;
}

interface ParsedWikiLink extends WikiTarget {
  label: string;
  rawTarget: string;
}

function displayName(target: string, heading: string | null): string {
  const note = target.split(/[\\/]/).at(-1)?.replace(/\.md$/i, "") || target;
  return heading ? `${note} › ${heading}` : note;
}

function parseBody(body: string): ParsedWikiLink | null {
  if (/\r|\n/.test(body)) return null;
  const separator = body.indexOf("|");
  const rawTarget = (separator >= 0 ? body.slice(0, separator) : body).trim();
  const alias = separator >= 0 ? body.slice(separator + 1).trim() : "";
  const hash = rawTarget.indexOf("#");
  const target = (hash >= 0 ? rawTarget.slice(0, hash) : rawTarget).trim();
  const heading = hash >= 0 ? rawTarget.slice(hash + 1).trim() || null : null;
  if (!target || target.includes("[") || target.includes("]")) return null;
  return { target, heading, label: alias || displayName(target, heading), rawTarget };
}

function escapeLabel(label: string): string {
  return label.replace(/\\/g, "\\\\").replace(/\]/g, "\\]");
}

/** encodeURIComponent leaves parentheses alone, but Markdown destinations do not. */
function encodeTarget(target: string): string {
  return encodeURIComponent(target).replace(/\(/g, "%28").replace(/\)/g, "%29");
}

function markdownLinkEnd(source: string, at: number): number {
  const image = source[at] === "!";
  const open = image ? at + 1 : at;
  if (source[open] !== "[" || source[open + 1] === "[") return -1;
  let brackets = 1;
  let close = open + 1;
  for (; close < source.length; close += 1) {
    if (source[close] === "\\") {
      close += 1;
      continue;
    }
    if (source[close] === "[") brackets += 1;
    if (source[close] === "]" && --brackets === 0) break;
  }
  if (close >= source.length) return -1;
  const next = source[close + 1];
  if (next === "(") {
    let depth = 1;
    for (let index = close + 2; index < source.length; index += 1) {
      if (source[index] === "\\") {
        index += 1;
        continue;
      }
      if (source[index] === "(") depth += 1;
      if (source[index] === ")" && --depth === 0) return index + 1;
    }
  }
  if (next === "[") {
    const end = source.indexOf("]", close + 2);
    if (end >= 0) return end + 1;
  }
  return -1;
}

/**
 * Turns wikilinks into ordinary Markdown anchors while leaving source line
 * structure intact. Code, escaped forms, Obsidian embeds and existing
 * Markdown links/images are deliberately opaque.
 */
export function rewriteWikiLinks(markdown: string): string {
  let output = "";
  let index = 0;
  let lineStart = true;
  let fence: { char: string; length: number } | null = null;

  while (index < markdown.length) {
    if (lineStart) {
      const lineEnd = markdown.indexOf("\n", index);
      const end = lineEnd < 0 ? markdown.length : lineEnd + 1;
      const line = markdown.slice(index, lineEnd < 0 ? markdown.length : lineEnd);
      // Blockquote markers are container syntax: code inside them starts after
      // the last marker, while ordinary quoted prose can still contain links.
      const quotePrefix = /^(?:(?: {0,3}>[ \t]?)+)/.exec(line)?.[0] ?? "";
      const content = line.slice(quotePrefix.length);
      const marker = /^( {0,3})(`{3,}|~{3,})/.exec(content);
      if (marker) {
        const run = marker[2]!;
        output += markdown.slice(index, end);
        if (!fence) fence = { char: run[0]!, length: run.length };
        else if (run[0] === fence.char && run.length >= fence.length) fence = null;
        index = end;
        lineStart = true;
        continue;
      }
      if (!fence && /^(?: {4}|\t)/.test(content)) {
        output += markdown.slice(index, end);
        index = end;
        lineStart = true;
        continue;
      }
    }

    const char = markdown[index]!;
    if (fence) {
      output += char;
      index += 1;
      lineStart = char === "\n";
      continue;
    }

    const rawCode = /^<(code|pre)(?:\s|>)/i.exec(markdown.slice(index));
    if (rawCode) {
      const endTag = `</${rawCode[1]!.toLowerCase()}>`;
      const close = markdown.toLowerCase().indexOf(endTag, index + rawCode[0].length);
      const end = close < 0 ? markdown.length : close + endTag.length;
      output += markdown.slice(index, end);
      lineStart = output.endsWith("\n");
      index = end;
      continue;
    }

    if (char === "`") {
      let length = 1;
      while (markdown[index + length] === "`") length += 1;
      const marker = "`".repeat(length);
      const close = markdown.indexOf(marker, index + length);
      const end = close < 0 ? index + length : close + length;
      output += markdown.slice(index, end);
      index = end;
      lineStart = false;
      continue;
    }

    if (char === "\\" && index + 1 < markdown.length) {
      output += markdown.slice(index, index + 2);
      index += 2;
      lineStart = false;
      continue;
    }

    const ordinaryEnd = (char === "[" || char === "!") ? markdownLinkEnd(markdown, index) : -1;
    if (ordinaryEnd >= 0) {
      output += markdown.slice(index, ordinaryEnd);
      lineStart = false;
      index = ordinaryEnd;
      continue;
    }

    if (char === "[" && markdown[index + 1] === "[" && markdown[index - 1] !== "!") {
      const close = markdown.indexOf("]]", index + 2);
      if (close >= 0) {
        const parsed = parseBody(markdown.slice(index + 2, close));
        if (parsed) {
          output += `[${escapeLabel(parsed.label)}](${WIKI_HREF_PREFIX}${encodeTarget(parsed.rawTarget)})`;
          index = close + 2;
          lineStart = false;
          continue;
        }
      }
    }

    output += char;
    index += 1;
    lineStart = char === "\n";
  }
  return output;
}

/** Reads a rewritten anchor and returns the backend-safe target plus heading. */
export function wikiTargetFromHref(href: string): WikiTarget | null {
  if (!href.startsWith(WIKI_HREF_PREFIX)) return null;
  let raw = href.slice(WIKI_HREF_PREFIX.length);
  try {
    raw = decodeURIComponent(raw);
  } catch {
    return null;
  }
  const parsed = parseBody(raw);
  return parsed ? { target: parsed.target, heading: parsed.heading } : null;
}
