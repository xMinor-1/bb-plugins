import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";
import plugin from "../server";

it("opens a wiki note through the registered RPC and keeps its comments on the destination", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "doc-review-wiki-rpc-"));
  const indexPath = path.join(root, "Index.md");
  const guidePath = path.join(root, "Guide.md");
  const quote = "Destination guidance for the acceptance test.";
  await Promise.all([
    writeFile(indexPath, "# Index\n\nContinue in [[Guide]].\n", "utf8"),
    writeFile(guidePath, `# Guide\n\n${quote}\n`, "utf8"),
  ]);

  const { bb, harness } = createFakePluginHost({
    pluginId: "doc-review",
    sdk: { system: { config: async () => ({ primaryHostId: null }) } },
  });
  try {
    await plugin(bb);
    expect(harness.inspection.registrations.rpcMethods).toContain("wiki.open");

    const opened = (await harness.callRpc("doc.open", {
      path: indexPath,
      source: {
        kind: "host",
        threadId: null,
        environmentId: null,
        projectId: null,
        experimental_hostId: null,
      },
    })) as { doc: { id: string; name: string; absPath: string; version: string } };
    const followed = (await harness.callRpc("wiki.open", {
      docId: opened.doc.id,
      target: "Guide",
    })) as { doc: { id: string; name: string; absPath: string; version: string } };

    expect(followed.doc.id).not.toBe(opened.doc.id);
    expect(followed.doc.name).toBe("Guide.md");
    expect(path.normalize(followed.doc.absPath)).toBe(path.normalize(await realpath(guidePath)));

    const comment = (await harness.callRpc("comments.create", {
      docId: followed.doc.id,
      anchor: {
        kind: "md-text",
        quote,
        prefix: "# Guide\n\n",
        suffix: "",
        startLine: 3,
        endLine: 3,
      },
      body: "Clarify this guidance.",
      docVersion: followed.doc.version,
    })) as { id: string; anchor: { kind: string; quote: string }; body: string };

    const sourceComments = (await harness.callRpc("comments.list", {
      docId: opened.doc.id,
    })) as { comments: unknown[] };
    const destinationComments = (await harness.callRpc("comments.list", {
      docId: followed.doc.id,
    })) as { comments: Array<{ id: string; anchor: { kind: string; quote: string }; body: string }> };
    expect(sourceComments.comments).toEqual([]);
    expect(destinationComments.comments).toMatchObject([
      { id: comment.id, anchor: { kind: "md-text", quote }, body: "Clarify this guidance." },
    ]);

    const handoff = (await harness.callRpc("comments.handoffPrompt", {
      docId: followed.doc.id,
      ids: [comment.id],
    })) as { prompt: string; ids: string[] };
    expect(handoff.ids).toEqual([comment.id]);
    expect(handoff.prompt).toContain("Guide.md");
    expect(handoff.prompt).toContain(quote);
    expect(handoff.prompt).not.toContain("Index.md");
  } finally {
    await harness.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
