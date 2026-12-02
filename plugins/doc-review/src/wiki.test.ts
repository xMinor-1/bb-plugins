import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveLocalWikiTarget, WikiTargetError } from "./wiki";

const scratch: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "doc-review-wiki-"));
  scratch.push(directory);
  return directory;
}

async function note(file: string, body = "# Note\n"): Promise<string> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, body, "utf8");
  return file;
}

afterEach(async () => {
  await Promise.all(scratch.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("local wiki note resolution", () => {
  it("opens a real sibling without scanning outside a vault", async () => {
    const root = await temporaryDirectory();
    const current = await note(path.join(root, "Index.md"), "See [[Design]].\n");
    const design = await note(path.join(root, "Design.md"));

    expect(await resolveLocalWikiTarget(current, "Design")).toBe(await realpath(design));
    await expect(resolveLocalWikiTarget(current, "nested/Design")).rejects.toMatchObject({ code: "invalid" });
  });

  it("uses the closest nested vault and finds one unique stem", async () => {
    const outer = await temporaryDirectory();
    await mkdir(path.join(outer, ".obsidian"));
    await note(path.join(outer, "Target.md"));
    const inner = path.join(outer, "nested-vault");
    await mkdir(path.join(inner, ".obsidian"), { recursive: true });
    const current = await note(path.join(inner, "profiles", "Index.md"));
    const target = await note(path.join(inner, "durable", "Target.md"));

    expect(await resolveLocalWikiTarget(current, "Target")).toBe(await realpath(target));
  });

  it("opens an explicit vault-relative target, with or without .md", async () => {
    const vault = await temporaryDirectory();
    await mkdir(path.join(vault, ".obsidian"));
    const current = await note(path.join(vault, "profiles", "Index.md"));
    const target = await note(path.join(vault, "people", "Design.md"));
    const expected = await realpath(target);

    expect(await resolveLocalWikiTarget(current, "people/Design")).toBe(expected);
    expect(await resolveLocalWikiTarget(current, "people/Design.md")).toBe(expected);
  });

  it("distinguishes missing and ambiguous notes", async () => {
    const vault = await temporaryDirectory();
    await mkdir(path.join(vault, ".obsidian"));
    const current = await note(path.join(vault, "Current.md"));
    await note(path.join(vault, "a", "Same.md"));
    await note(path.join(vault, "b", "Same.md"));

    await expect(resolveLocalWikiTarget(current, "Missing")).rejects.toMatchObject({ code: "missing" });
    await expect(resolveLocalWikiTarget(current, "Same")).rejects.toMatchObject({ code: "ambiguous" });
  });

  it("prefers an exact sibling over duplicate stems elsewhere in the vault", async () => {
    const vault = await temporaryDirectory();
    await mkdir(path.join(vault, ".obsidian"));
    const current = await note(path.join(vault, "profiles", "Current.md"));
    const sibling = await note(path.join(vault, "profiles", "Same.md"));
    await note(path.join(vault, "archive", "Same.md"));

    expect(await resolveLocalWikiTarget(current, "Same")).toBe(await realpath(sibling));
  });

  it("does not search hidden, VCS, trash, or dependency trees for bare names", async () => {
    const vault = await temporaryDirectory();
    await mkdir(path.join(vault, ".obsidian"));
    const current = await note(path.join(vault, "Current.md"));
    await note(path.join(vault, ".git", "objects", "Hidden.md"));
    await note(path.join(vault, ".trash", "Hidden.md"));
    await note(path.join(vault, "notes", ".private.md"));
    await note(path.join(vault, "node_modules", "package", "Hidden.md"));

    await expect(resolveLocalWikiTarget(current, "Hidden")).rejects.toMatchObject({ code: "missing" });
    await expect(resolveLocalWikiTarget(current, ".private")).rejects.toMatchObject({ code: "missing" });
  });

  it.each([
    "../secret",
    "/absolute",
    "C:/Windows/System32/drivers/etc/hosts",
    "//server/share/note",
    "\\\\server\\share\\note",
    "file:///tmp/note",
    "Note#heading",
    "Note|alias",
    "[[Note]]",
    "folder\\Note",
    "folder//Note",
  ])("rejects injected or escaping target %s", async (target) => {
    const vault = await temporaryDirectory();
    await mkdir(path.join(vault, ".obsidian"));
    const current = await note(path.join(vault, "Current.md"));

    await expect(resolveLocalWikiTarget(current, target)).rejects.toBeInstanceOf(WikiTargetError);
    await expect(resolveLocalWikiTarget(current, target)).rejects.toMatchObject({ code: "invalid" });
  });

  it("rejects an explicit path that escapes through a directory symlink", async () => {
    const parent = await temporaryDirectory();
    const vault = path.join(parent, "vault");
    const outside = path.join(parent, "outside");
    await mkdir(path.join(vault, ".obsidian"), { recursive: true });
    await mkdir(outside, { recursive: true });
    const current = await note(path.join(vault, "Current.md"));
    await note(path.join(outside, "Secret.md"));
    await symlink(outside, path.join(vault, "escape"), process.platform === "win32" ? "junction" : "dir");

    await expect(resolveLocalWikiTarget(current, "escape/Secret")).rejects.toMatchObject({ code: "invalid" });
  });
});
