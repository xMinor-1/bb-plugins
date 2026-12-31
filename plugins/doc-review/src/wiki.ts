// Resolve an Obsidian wiki-link target from a Markdown document that Doc
// Review already knows. The current document, not a path supplied by the UI,
// establishes the only directory tree the resolver may inspect.
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";

const MAX_TARGET_LENGTH = 512;
const MAX_SCAN_ENTRIES = 20_000;
const MAX_SCAN_DIRECTORIES = 5_000;
const MAX_SCAN_DEPTH = 64;

type WikiErrorCode = "invalid" | "missing" | "ambiguous" | "too-large";

export class WikiTargetError extends Error {
  readonly code: WikiErrorCode;

  constructor(code: WikiErrorCode, message: string) {
    super(message);
    this.name = "WikiTargetError";
    this.code = code;
  }
}

interface ParsedTarget {
  relativePath: string;
  stem: string;
  hasDirectory: boolean;
}

function invalid(message: string): never {
  throw new WikiTargetError("invalid", message);
}

/** Parse only the note-path part of `[[path/Name#heading|alias]]`. */
function parseTarget(target: string): ParsedTarget {
  if (target.length === 0 || target.length > MAX_TARGET_LENGTH || target !== target.trim()) {
    invalid("Invalid wiki note path.");
  }
  // The UI removes aliases and headings, but rejecting their syntax here
  // prevents a future caller from turning this resolver into a link parser.
  if (
    /[\u0000-\u001f\u007f\\|#\[\]<>:"?*]/.test(target) ||
    target.startsWith("/") ||
    /^[a-z][a-z0-9+.-]*:/i.test(target)
  ) {
    invalid("Invalid wiki note path.");
  }

  const parts = target.split("/");
  if (
    parts.some(
      (part) =>
        part.length === 0 ||
        part.length > 255 ||
        part === "." ||
        part === ".." ||
        part.endsWith(".") ||
        part.endsWith(" "),
    )
  ) {
    invalid("Invalid wiki note path.");
  }

  const last = parts.at(-1)!;
  const hasMarkdownExtension = last.toLowerCase().endsWith(".md");
  const stem = hasMarkdownExtension ? last.slice(0, -3) : last;
  if (!stem) invalid("Invalid wiki note path.");
  if (!hasMarkdownExtension) parts[parts.length - 1] = `${last}.md`;
  return {
    relativePath: parts.join(path.sep),
    stem,
    hasDirectory: parts.length > 1,
  };
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

async function closestVaultRoot(sourceDirectory: string): Promise<string | null> {
  let directory = sourceDirectory;
  while (true) {
    const marker = path.join(directory, ".obsidian");
    const markerInfo = await stat(marker).catch(() => null);
    if (markerInfo?.isDirectory()) return directory;
    const parent = path.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}

async function requireSafeMarkdown(candidate: string, root: string, target: string): Promise<string> {
  const info = await lstat(candidate).catch(() => null);
  if (!info) throw new WikiTargetError("missing", `Wiki note not found: ${target}`);

  const resolved = await realpath(candidate).catch(() => null);
  if (!resolved || !isWithin(root, resolved)) {
    throw new WikiTargetError("invalid", "The wiki note path leaves its trusted root through a symlink.");
  }
  const resolvedInfo = await stat(resolved).catch(() => null);
  if (!resolvedInfo?.isFile() || path.extname(resolved).toLowerCase() !== ".md") {
    throw new WikiTargetError("missing", `Wiki note not found: ${target}`);
  }
  return resolved;
}

/**
 * Find one basename in a known Obsidian vault. There is deliberately no cache:
 * every open sees current metadata, and a bounded walk fails closed instead of
 * returning a partial or stale answer.
 */
async function findUniqueStem(vaultRoot: string, wantedStem: string, target: string): Promise<string> {
  const wanted = wantedStem.normalize("NFC").toLowerCase();
  const pending: Array<{ directory: string; depth: number }> = [{ directory: vaultRoot, depth: 0 }];
  const matches: string[] = [];
  let entriesSeen = 0;
  let directoriesSeen = 0;

  while (pending.length > 0) {
    const next = pending.pop()!;
    directoriesSeen += 1;
    if (directoriesSeen > MAX_SCAN_DIRECTORIES || next.depth > MAX_SCAN_DEPTH) {
      throw new WikiTargetError("too-large", "This Obsidian vault is too large to resolve wiki links safely.");
    }
    const entries = await readdir(next.directory, { withFileTypes: true }).catch(() => {
      throw new WikiTargetError("invalid", "Could not read this Obsidian vault safely.");
    });
    for (const entry of entries) {
      entriesSeen += 1;
      if (entriesSeen > MAX_SCAN_ENTRIES) {
        throw new WikiTargetError("too-large", "This Obsidian vault is too large to resolve wiki links safely.");
      }
      const lowerName = entry.name.toLowerCase();
      // Obsidian's own state, VCS/runtime metadata and hidden notes are not
      // user-facing bare-link candidates. Explicit vault-relative paths still
      // work, but a basename scan never descends into these potentially large
      // or surprising trees.
      if (entry.name.startsWith(".") || lowerName === "node_modules") continue;
      const entryPath = path.join(next.directory, entry.name);
      // Never traverse directory symlinks or index file symlinks. An explicit
      // path is checked with realpath separately, so it can produce a useful
      // escape error instead of silently disappearing.
      if (entry.isDirectory()) {
        pending.push({ directory: entryPath, depth: next.depth + 1 });
      } else if (
        entry.isFile() &&
        path.extname(entry.name).toLowerCase() === ".md" &&
        path.basename(entry.name, path.extname(entry.name)).normalize("NFC").toLowerCase() === wanted
      ) {
        matches.push(entryPath);
        if (matches.length > 1) {
          throw new WikiTargetError("ambiguous", `Wiki note is ambiguous: ${target}`);
        }
      }
    }
  }

  if (matches.length === 0) throw new WikiTargetError("missing", `Wiki note not found: ${target}`);
  return requireSafeMarkdown(matches[0]!, vaultRoot, target);
}

/**
 * Resolve a local Markdown wiki target. Without an identified vault the
 * resolver only checks a sibling file; it never broad-scans an arbitrary
 * directory tree.
 */
export async function resolveLocalWikiTarget(sourcePath: string, target: string): Promise<string> {
  const parsed = parseTarget(target);
  const sourceReal = await realpath(sourcePath).catch(() => null);
  const sourceInfo = sourceReal ? await stat(sourceReal).catch(() => null) : null;
  if (!sourceReal || !sourceInfo?.isFile()) {
    throw new WikiTargetError("missing", "The current Markdown document no longer exists.");
  }

  const sourceDirectory = path.dirname(sourceReal);
  const vaultRoot = await closestVaultRoot(sourceDirectory);
  const trustedRoot = await realpath(vaultRoot ?? sourceDirectory);

  if (!vaultRoot) {
    if (parsed.hasDirectory) {
      invalid("Without an Obsidian vault, wiki links can only open sibling notes.");
    }
    return requireSafeMarkdown(path.join(trustedRoot, parsed.relativePath), trustedRoot, target);
  }

  if (parsed.hasDirectory) {
    const candidate = path.resolve(trustedRoot, parsed.relativePath);
    if (!isWithin(trustedRoot, candidate)) invalid("The wiki note path leaves its trusted root.");
    return requireSafeMarkdown(candidate, trustedRoot, target);
  }
  // Obsidian resolves a same-folder note naturally. Prefer that exact file
  // before the vault-wide basename search; duplicates elsewhere therefore do
  // not make a local link ambiguous.
  const sibling = path.join(sourceDirectory, parsed.relativePath);
  if (await lstat(sibling).catch(() => null)) {
    return requireSafeMarkdown(sibling, trustedRoot, target);
  }
  return findUniqueStem(trustedRoot, parsed.stem, target);
}
