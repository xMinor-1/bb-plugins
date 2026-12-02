import { describe, expect, it } from "vitest";
import { rewriteWikiLinks, wikiTargetFromHref } from "./wiki-links";

describe("rewriteWikiLinks", () => {
  it("renders note and aliased links as native Markdown anchors", () => {
    const rendered = rewriteWikiLinks("See [[Welcome]] and [[guides/Setup#Details|the guide]].");
    expect(rendered).toContain("[Welcome](#doc-review-wiki=Welcome)");
    expect(rendered).toContain("[the guide](#doc-review-wiki=guides%2FSetup%23Details)");
  });

  it("encodes parentheses that would terminate a Markdown destination", () => {
    expect(rewriteWikiLinks("[[guides/Plan (draft)|draft plan]]")).toBe(
      "[draft plan](#doc-review-wiki=guides%2FPlan%20%28draft%29)",
    );
  });

  it("does not process code, escapes, embeds, or ordinary links and images", () => {
    const source = [
      "`[[inline]]` and \\[[escaped]] and ![[image.png]]",
      "[ordinary [[label]]](https://example.com)",
      "[ordinary target](guides/Plan_(draft).md)",
      "![alt [[text]]](image.png)",
      "```md",
      "[[fenced]]",
      "```",
      "<code>[[html-code]]</code>",
      "    [[indented-code]]",
      "> ```md",
      "> [[quoted-fence]]",
      "> ```",
    ].join("\n");
    expect(rewriteWikiLinks(source)).toBe(source);
  });

  it("still renders wikilinks in ordinary blockquote prose", () => {
    expect(rewriteWikiLinks("> See [[guides/Setup|the guide]].")).toBe(
      "> See [the guide](#doc-review-wiki=guides%2FSetup).",
    );
  });

  it("keeps line count stable for source-line comment anchors", () => {
    const source = "first [[Welcome]]\n\nsecond [[guides/Setup|label]]";
    expect(rewriteWikiLinks(source).split("\n")).toHaveLength(source.split("\n").length);
  });
});

describe("wikiTargetFromHref", () => {
  it("removes aliases and headings before the RPC boundary", () => {
    const href = rewriteWikiLinks("[[guides/Setup#Details|the guide]]").match(/\((#[^)]+)\)/)?.[1];
    expect(wikiTargetFromHref(href ?? "")).toEqual({ target: "guides/Setup", heading: "Details" });
  });

  it("rejects malformed or unrelated hrefs", () => {
    expect(wikiTargetFromHref("https://example.com")).toBeNull();
    expect(wikiTargetFromHref("#doc-review-wiki=%E0%A4%A")).toBeNull();
  });
});
