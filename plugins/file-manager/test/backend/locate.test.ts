// §10.2 — resolving a file link into "which folder should open".
//
// The interesting half is the missing target: an agent writes a glob or a path
// that has since moved, and answering "not found" would be useless. These
// cover the walk up to the nearest existing folder, the glob hint the panel
// filters on, and the one case that is still a refusal — a path outside the
// hard root.
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BbPluginApi } from "@get-bb/plugin-sdk";

import { isFileManagerError } from "../../src/errors";
import { locateFile, resolveThreadWorkspace, type FileOpenerSource } from "../../src/locate";
import { initRoot } from "../../src/root";

let root = "";
let outside = "";

const HOST_SOURCE: FileOpenerSource = {
  kind: "host",
  threadId: null,
  environmentId: null,
  projectId: null,
};

/** Only the two SDK areas locate.ts can reach, stubbed per test. */
function fakeBb(overrides: {
  environmentPath?: string | null;
  storageRootPath?: string;
}): BbPluginApi {
  return {
    sdk: {
      environments: {
        get: vi.fn(async () => ({
          path: overrides.environmentPath ?? null,
          hostId: "host_1",
        })),
      },
      // Only `storageLocation`: bb 0.43 refuses a `storagePaths` call that asks
      // for no entries, so reaching for it here would fail in the real host.
      threads: {
        storageLocation: vi.fn(async () => ({
          hostId: "host_1",
          storageRootPath: overrides.storageRootPath ?? root,
        })),
      },
    },
  } as unknown as BbPluginApi;
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "fm-locate-")));
  outside = await realpath(await mkdtemp(path.join(tmpdir(), "fm-outside-")));
  await initRoot(root);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

describe("locateFile", () => {
  it("answers a file that exists with its own folder and name", async () => {
    await mkdir(path.join(root, "notes"), { recursive: true });
    await writeFile(path.join(root, "notes", "todo.md"), "# todo\n");

    const located = await locateFile(fakeBb({}), {
      path: path.join(root, "notes", "todo.md"),
      source: HOST_SOURCE,
    });

    expect(located).toEqual({
      dirPath: path.join(root, "notes"),
      absolutePath: path.join(root, "notes", "todo.md"),
      name: "todo.md",
      exists: true,
      isDirectory: false,
      matchHint: null,
    });
  });

  it("answers a folder link with the folder itself and nothing to select", async () => {
    await mkdir(path.join(root, "notes"), { recursive: true });

    const located = await locateFile(fakeBb({}), {
      path: path.join(root, "notes"),
      source: HOST_SOURCE,
    });

    expect(located.dirPath).toBe(path.join(root, "notes"));
    expect(located.isDirectory).toBe(true);
    expect(located.exists).toBe(true);
    expect(located.name).toBe("");
  });

  it("walks up to the nearest existing folder when the file is gone", async () => {
    await mkdir(path.join(root, "backups"), { recursive: true });

    const located = await locateFile(fakeBb({}), {
      path: path.join(root, "backups", "gone.md"),
      source: HOST_SOURCE,
    });

    expect(located.dirPath).toBe(path.join(root, "backups"));
    expect(located.exists).toBe(false);
    expect(located.name).toBe("gone.md");
    // An exact name that is simply missing filters to an empty folder, which
    // says less than the folder does.
    expect(located.matchHint).toBeNull();
  });

  it("resolves a relative host path under the root, not the server's cwd", async () => {
    await mkdir(path.join(root, "notes"), { recursive: true });

    const located = await locateFile(fakeBb({}), {
      path: "notes/todo.md",
      source: HOST_SOURCE,
    });

    expect(located.absolutePath).toBe(path.join(root, "notes", "todo.md"));
    expect(located.dirPath).toBe(path.join(root, "notes"));
  });

  it("keeps walking past folders that do not exist either", async () => {
    const located = await locateFile(fakeBb({}), {
      path: path.join(root, "no", "such", "tree", "file.txt"),
      source: HOST_SOURCE,
    });

    expect(located.dirPath).toBe(root);
    expect(located.exists).toBe(false);
  });

  it("turns a glob name into a filter the panel can use", async () => {
    await mkdir(path.join(root, "backups"), { recursive: true });

    const located = await locateFile(fakeBb({}), {
      path: path.join(root, "backups", "*-otlozhena-2026-08-25.md"),
      source: HOST_SOURCE,
    });

    expect(located.dirPath).toBe(path.join(root, "backups"));
    expect(located.exists).toBe(false);
    expect(located.matchHint).toBe("-otlozhena-2026-08-25.md");
  });

  it("picks the longest literal run out of a multi-glob name", async () => {
    const located = await locateFile(fakeBb({}), {
      path: path.join(root, "*-report-2026*.csv"),
      source: HOST_SOURCE,
    });

    expect(located.matchHint).toBe("-report-2026");
  });

  it("refuses a path outside the hard root instead of walking up to it", async () => {
    const error: unknown = await locateFile(fakeBb({}), {
      path: path.join(outside, "secrets.txt"),
      source: HOST_SOURCE,
    }).then(
      () => {
        throw new Error("expected path_escape");
      },
      (reason: unknown) => reason,
    );

    expect(isFileManagerError(error)).toBe(true);
    expect((error as { code: string }).code).toBe("path_escape");
  });

  it("resolves a workspace path against the environment's checkout", async () => {
    const checkout = path.join(root, "worktree");
    await mkdir(path.join(checkout, "src"), { recursive: true });
    await writeFile(path.join(checkout, "src", "index.ts"), "export {};\n");

    const located = await locateFile(fakeBb({ environmentPath: checkout }), {
      path: "src/index.ts",
      source: {
        kind: "workspace",
        threadId: "thr_1",
        environmentId: "env_1",
        projectId: "proj_1",
      },
    });

    expect(located.absolutePath).toBe(path.join(checkout, "src", "index.ts"));
    expect(located.dirPath).toBe(path.join(checkout, "src"));
    expect(located.exists).toBe(true);
  });

  it("says so when the environment has no checkout on disk", async () => {
    const error: unknown = await locateFile(fakeBb({ environmentPath: null }), {
      path: "src/index.ts",
      source: {
        kind: "workspace",
        threadId: "thr_1",
        environmentId: "env_1",
        projectId: null,
      },
    }).then(
      () => {
        throw new Error("expected unsupported");
      },
      (reason: unknown) => reason,
    );

    expect((error as { code: string }).code).toBe("unsupported");
  });

  it("resolves a thread-storage path against the thread's storage root", async () => {
    const storage = path.join(root, "storage");
    await mkdir(path.join(storage, "Attachments"), { recursive: true });
    await writeFile(path.join(storage, "Attachments", "shot.png"), "png");

    const bb = fakeBb({ storageRootPath: storage });
    const located = await locateFile(bb, {
      path: "Attachments/shot.png",
      source: {
        kind: "thread-storage",
        threadId: "thr_1",
        environmentId: null,
        projectId: null,
      },
    });

    expect(located.dirPath).toBe(path.join(storage, "Attachments"));
    expect(located.name).toBe("shot.png");
    expect(located.exists).toBe(true);
    expect(bb.sdk.threads.storageLocation).toHaveBeenCalledWith({ threadId: "thr_1" });
  });
});

describe("locateFile on a connected host", () => {
  const CHECKOUT = "/sdb-disk/src/unreal/smash-cars";
  const WORKSPACE: FileOpenerSource = {
    kind: "workspace",
    threadId: "thr_1",
    environmentId: "env_1",
    projectId: null,
  };

  /** A POSIX checkout on host "gpu" while this server's own host is "local". */
  function remoteBb(maxPermissionMode: "full" | "auto" = "full") {
    const directory = vi.fn(async ({ path: folder }: { hostId: string; path?: string }) => {
      if (folder === undefined) return { directory: "/home/dev", entries: [], parent: "/home" };
      if (folder === CHECKOUT) {
        return {
          directory: CHECKOUT,
          entries: [
            { name: "AGENTS.md", path: `${CHECKOUT}/AGENTS.md`, kind: "file" },
            { name: "Source", path: `${CHECKOUT}/Source`, kind: "directory" },
          ],
          parent: "/sdb-disk/src/unreal",
        };
      }
      if (folder.startsWith(CHECKOUT + "/gone")) throw new Error("ENOENT");
      return { directory: folder, entries: [], parent: null };
    });
    const bb = {
      sdk: {
        environments: { get: vi.fn(async () => ({ path: CHECKOUT, hostId: "gpu" })) },
        hosts: {
          list: vi.fn(async () => [
            { id: "gpu", name: "gpu", status: "connected", lifecycle: { phase: "active" }, maxPermissionMode },
          ]),
          directory,
        },
        files: { createPreview: vi.fn() },
      },
    } as unknown as BbPluginApi;
    return { bb, directory };
  }
  const primary = async () => "local";

  it("resolves a relative path in the host's POSIX spelling, never this OS's", async () => {
    const { bb } = remoteBb();
    await expect(locateFile(bb, { path: "AGENTS.md", source: WORKSPACE }, primary)).resolves.toEqual({
      dirPath: CHECKOUT,
      absolutePath: `${CHECKOUT}/AGENTS.md`,
      name: "AGENTS.md",
      exists: true,
      isDirectory: false,
      matchHint: null,
      hostId: "gpu",
    });
  });

  it("opens a folder link as that folder and walks up from a missing one", async () => {
    const { bb } = remoteBb();
    await expect(locateFile(bb, { path: "Source", source: WORKSPACE }, primary)).resolves.toMatchObject({
      dirPath: `${CHECKOUT}/Source`, exists: true, isDirectory: true, name: "", hostId: "gpu",
    });
    await expect(locateFile(bb, { path: "gone/deeper/*-x.md", source: WORKSPACE }, primary)).resolves.toMatchObject({
      dirPath: CHECKOUT,
      absolutePath: `${CHECKOUT}/gone/deeper/*-x.md`,
      exists: false,
      matchHint: "-x.md",
    });
  });

  it("rejects a ../ escape out of the host's browsing root before listing it", async () => {
    const { bb, directory } = remoteBb("auto");
    vi.mocked(bb.sdk.environments.get).mockResolvedValue({ path: "/home/dev/repo", hostId: "gpu" } as never);
    await expect(locateFile(bb, { path: "../../../etc/passwd", source: WORKSPACE }, primary))
      .rejects.toMatchObject({ code: "path_escape" });
    expect(directory.mock.calls.every(([args]) => args.path === undefined)).toBe(true);
  });

  it("keeps resolving locally when the environment is on this machine", async () => {
    const checkout = path.join(root, "worktree");
    await mkdir(checkout, { recursive: true });
    await writeFile(path.join(checkout, "AGENTS.md"), "# agents\n");
    const located = await locateFile(
      fakeBb({ environmentPath: checkout }),
      { path: "AGENTS.md", source: WORKSPACE },
      async () => "host_1",
    );
    expect(located).toEqual({
      dirPath: checkout,
      absolutePath: path.join(checkout, "AGENTS.md"),
      name: "AGENTS.md",
      exists: true,
      isDirectory: false,
      matchHint: null,
    });
  });

  it("reports a remote thread checkout as outside the root without touching this disk", async () => {
    const { bb } = remoteBb();
    (bb.sdk as unknown as { threads: unknown }).threads = { get: vi.fn(async () => ({ environmentId: "env_1" })) };
    await expect(resolveThreadWorkspace(bb, { threadId: "thr_1" }, primary)).resolves.toEqual({
      path: CHECKOUT, insideRoot: false, reason: "outside_root",
    });
  });
});
