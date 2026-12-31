import type { PluginFileOpenerSource } from "@get-bb/plugin-sdk/app";
import { describe, expect, it } from "vitest";
import { fileTargetFor } from "./file-target";

const source: PluginFileOpenerSource = {
  kind: "workspace", environmentId: "env-1", threadId: "thread-1", projectId: null,
};

describe("wikilink file tab targets", () => {
  it("opens the resolved file under its workspace identity", () => {
    expect(fileTargetFor("c:/vault/notes/SOUL.md", "host-1", source, "C:/Vault")).toEqual({
      kind: "workspace", environmentId: "env-1", path: "notes/SOUL.md",
    });
  });

  it("keeps thread storage scoped to the thread", () => {
    expect(fileTargetFor("/store/SOUL.md", "host-1", { ...source, kind: "thread-storage" }, "/store")).toEqual({
      kind: "thread-storage", threadId: "thread-1", path: "SOUL.md",
    });
  });

  it("uses a host file target for a note outside the workspace root", () => {
    expect(fileTargetFor("/vault/other/SOUL.md", "host-1", source, "/vault/work")).toEqual({
      kind: "host", hostId: "host-1", path: "/vault/other/SOUL.md",
    });
    expect(fileTargetFor("/vault/other/SOUL.md", null, source, "/vault/work")).toBeNull();
  });
});
