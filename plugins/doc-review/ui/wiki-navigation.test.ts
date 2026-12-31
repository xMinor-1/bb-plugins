import { describe, expect, it } from "vitest";
import type { ReviewDoc } from "../src/types";
import {
  FileWikiNavigationHandoffStore,
  popReviewLocation,
  pushReviewLocation,
  type FileReviewLocation,
  type ReviewLocation,
} from "./wiki-navigation";

function doc(id: string): ReviewDoc {
  return {
    id,
    kind: "md",
    name: `${id}.md`,
    absPath: `C:/wiki/${id}.md`,
    hostId: "host-1",
    previewHostId: "host-1",
    version: `v-${id}`,
  };
}

describe("review wikilink navigation", () => {
  it("tracks the real current document through successive navigation and back", () => {
    let current: ReviewLocation = { doc: doc("Home"), heading: null };
    let history: ReviewLocation[] = [];

    ({ current, history } = pushReviewLocation(history, current, doc("Guide"), null));
    ({ current, history } = pushReviewLocation(history, current, doc("Reference"), "Options"));
    expect(current).toMatchObject({ doc: { id: "Reference" }, heading: "Options" });

    ({ current, history } = popReviewLocation(history, current));
    expect(current.doc.id).toBe("Guide");
    ({ current, history } = popReviewLocation(history, current));
    expect(current.doc.id).toBe("Home");
    expect(history).toEqual([]);
  });

  it("hands a cross-file chain to an existing tab and keeps the departure route for Back", () => {
    const store = new FileWikiNavigationHandoffStore();
    const homeTarget = { kind: "host" as const, hostId: "fallback-host", path: "/outside/Home.md" };
    const history: FileReviewLocation[] = [{ docId: "Home", heading: "Intro", target: homeTarget }];
    const guideKey = store.key("thread-1", "Guide");
    const arrivals: number[] = [];
    const unsubscribe = store.subscribe(guideKey, () => arrivals.push(store.read(guideKey).revision));

    store.activate(
      guideKey,
      history,
      "Install",
      { kind: "host", hostId: "host-1", path: "/wiki/Guide.md" },
      () => true,
      "declined",
    );
    expect(arrivals).toEqual([1]);
    const guide = store.read(guideKey);
    expect(guide).toMatchObject({ history: [{ target: homeTarget }] });

    const previous = guide?.history.at(-1);
    expect(previous).toBeDefined();
    expect(previous?.target).not.toBeNull();
    if (previous?.target) {
      store.activate(
        store.key("thread-1", previous.docId),
        guide?.history.slice(0, -1) ?? [],
        previous.heading,
        previous.target,
        () => true,
        "declined",
      );
    }
    store.clear(guideKey);
    expect(store.read(store.key("thread-1", "Home"))).toMatchObject({ heading: "Intro", history: [] });
    expect(store.read(guideKey)).toEqual({ revision: 0, heading: null, history: [] });
    unsubscribe();
  });

  it("does not publish a handoff when the host declines the target", () => {
    const store = new FileWikiNavigationHandoffStore();

    expect(() =>
      store.activate(
        store.key("thread-1", "Guide"),
        [],
        "Install",
        { kind: "host", hostId: "host-1", path: "/wiki/Guide.md" },
        () => false,
        "declined",
      ),
    ).toThrow("declined");
    expect(store.read(store.key("thread-1", "Guide"))).toEqual({ revision: 0, heading: null, history: [] });
  });

  it("retains a handoff for remount while isolating scopes", () => {
    const store = new FileWikiNavigationHandoffStore();
    store.publish(store.key("project-a", "Guide"), [], "Alpha");

    expect(store.read(store.key("project-a", "Guide"))).toMatchObject({ heading: "Alpha", revision: 1 });
    expect(store.read(store.key("project-b", "Guide"))).toEqual({ revision: 0, heading: null, history: [] });
  });

  it("keeps same-file headings in the local Back chain", () => {
    const store = new FileWikiNavigationHandoffStore();
    const key = store.key("thread-1", "Guide");
    store.publish(key, [{ docId: "Guide", heading: "Intro", target: null }], "Install");
    const current = store.read(key);
    const previous = current.history.at(-1)!;

    store.publish(key, current.history.slice(0, -1), previous.heading);
    expect(store.read(key)).toMatchObject({ heading: "Intro", history: [] });
  });

  it("bounds native Back history", () => {
    const store = new FileWikiNavigationHandoffStore();
    const history: FileReviewLocation[] = Array.from({ length: 60 }, (_, index) => ({
      docId: `Note-${index}`,
      heading: null,
      target: { kind: "host" as const, hostId: "host-1", path: `/wiki/Note-${index}.md` },
    }));

    const key = store.key("thread-1", "Last");
    store.publish(key, history, null);
    const retained = store.read(key).history;
    expect(retained).toHaveLength(50);
    expect(retained[0]?.docId).toBe("Note-10");
  });
});
