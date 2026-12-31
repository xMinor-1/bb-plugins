import type { ExperimentalLiveFileTarget, PluginFileOpenerSource } from "@get-bb/plugin-sdk/app";
import { documentRelativePath } from "./md-blocks";

/** Prefer the opener's original file namespace so BB can reuse an existing tab. */
export function fileTargetFor(
  absPath: string,
  previewHostId: string | null,
  source: PluginFileOpenerSource,
  rootPath: string | null,
): ExperimentalLiveFileTarget | null {
  const relative = rootPath && documentRelativePath(absPath, rootPath);
  if (relative && source.kind === "workspace" && source.environmentId) {
    return { kind: "workspace", environmentId: source.environmentId, path: relative };
  }
  if (relative && source.kind === "thread-storage" && source.threadId) {
    return { kind: "thread-storage", threadId: source.threadId, path: relative };
  }
  return previewHostId ? { kind: "host", hostId: previewHostId, path: absPath } : null;
}
