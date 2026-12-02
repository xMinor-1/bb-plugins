import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type SetStateAction,
} from "react";
import type { ExperimentalLiveFileTarget } from "@get-bb/plugin-sdk/app";
import type { ReviewDoc } from "../src/types";
import { useReviewRpc } from "./use-review";

export interface ReviewLocation {
  doc: ReviewDoc;
  heading: string | null;
}

export function pushReviewLocation(
  history: readonly ReviewLocation[],
  current: ReviewLocation,
  doc: ReviewDoc,
  heading: string | null,
): { history: ReviewLocation[]; current: ReviewLocation } {
  return { history: [...history, current], current: { doc, heading } };
}

export function popReviewLocation(
  history: readonly ReviewLocation[],
  current: ReviewLocation,
): { history: ReviewLocation[]; current: ReviewLocation } {
  const previous = history.at(-1);
  return previous
    ? { history: history.slice(0, -1), current: previous }
    : { history: [...history], current };
}

export interface FileReviewLocation {
  docId: string;
  heading: string | null;
  /** Null is sufficient for same-file history, which never asks the host. */
  target: ExperimentalLiveFileTarget | null;
}

interface FileWikiSnapshot {
  revision: number;
  history: FileReviewLocation[];
  heading: string | null;
}

const EMPTY_FILE_WIKI_SNAPSHOT: FileWikiSnapshot = { revision: 0, history: [], heading: null };
const MAX_FILE_WIKI_ENTRIES = 128;
const MAX_FILE_WIKI_HISTORY = 50;

/** Process-local, bounded handoff between native file tabs. */
export class FileWikiNavigationHandoffStore {
  private revision = 0;
  private readonly snapshots = new Map<string, FileWikiSnapshot>();
  private readonly listeners = new Map<string, Set<() => void>>();

  key(scope: string, docId: string) {
    return JSON.stringify([scope, docId]);
  }

  read(key: string | null) {
    return (key && this.snapshots.get(key)) || EMPTY_FILE_WIKI_SNAPSHOT;
  }

  publish(key: string, history: readonly FileReviewLocation[], heading: string | null) {
    const snapshot = { revision: ++this.revision, history: history.slice(-MAX_FILE_WIKI_HISTORY), heading };
    this.snapshots.delete(key);
    this.snapshots.set(key, snapshot);
    while (this.snapshots.size > MAX_FILE_WIKI_ENTRIES) {
      const oldest = this.snapshots.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.clear(oldest);
      this.notify(oldest);
    }
    this.notify(key);
    return snapshot;
  }

  activate(
    key: string,
    history: readonly FileReviewLocation[],
    heading: string | null,
    target: ExperimentalLiveFileTarget,
    openFile: (target: ExperimentalLiveFileTarget) => boolean,
    refusalMessage: string,
  ) {
    if (!openFile(target)) throw new Error(refusalMessage);
    return this.publish(key, history, heading);
  }

  clear(key: string) {
    if (!this.snapshots.delete(key)) return;
    this.notify(key);
  }

  subscribe(key: string | null, listener: () => void) {
    if (!key) return () => undefined;
    const listeners = this.listeners.get(key) ?? new Set<() => void>();
    listeners.add(listener);
    this.listeners.set(key, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(key);
    };
  }

  private notify(key: string) {
    for (const listener of this.listeners.get(key) ?? []) listener();
  }
}

const fileWikiHandoffs = new FileWikiNavigationHandoffStore();

/**
 * Wikilink navigation for bb's native file opener. Cross-file navigation is
 * delegated to the host, while a short handoff lets the destination tab (new,
 * remounted, or already open) receive its heading and explicit Back chain.
 */
export function useFileWikiNavigation({
  doc,
  scope,
  targetFor,
  openFile,
  onError,
}: {
  doc: ReviewDoc | null;
  scope: string;
  targetFor: (doc: ReviewDoc) => ExperimentalLiveFileTarget | null;
  openFile: (target: ExperimentalLiveFileTarget) => boolean;
  onError: (cause: unknown) => void;
}) {
  const rpc = useReviewRpc();
  const key = doc ? fileWikiHandoffs.key(scope, doc.id) : null;
  const snapshot = useSyncExternalStore(
    useCallback((listener) => fileWikiHandoffs.subscribe(key, listener), [key]),
    useCallback(() => fileWikiHandoffs.read(key), [key]),
    useCallback(() => fileWikiHandoffs.read(key), [key]),
  );
  const request = useRef(0);

  useEffect(() => {
    request.current += 1;
    return () => {
      request.current += 1;
    };
  }, [key, snapshot.revision]);

  const openWiki = useCallback(
    async (target: string, heading: string | null) => {
      if (!doc || !key) return;
      const serial = ++request.current;
      try {
        const result = await rpc.call("wiki.open", { docId: doc.id, target });
        if (serial !== request.current) return;
        if (result.doc.id === doc.id) {
          fileWikiHandoffs.publish(
            key,
            [...snapshot.history, { docId: doc.id, heading: snapshot.heading, target: targetFor(doc) }],
            heading,
          );
          return;
        }
        const currentTarget = targetFor(doc);
        const nextTarget = targetFor(result.doc);
        if (!currentTarget || !nextTarget) throw new Error("BB has no native file route for this wiki note");
        fileWikiHandoffs.activate(
          fileWikiHandoffs.key(scope, result.doc.id),
          [...snapshot.history, { docId: doc.id, heading: snapshot.heading, target: currentTarget }],
          heading,
          nextTarget,
          openFile,
          "BB declined to open the wiki note",
        );
      } catch (cause) {
        if (serial === request.current) onError(cause);
      }
    },
    [doc, key, onError, openFile, rpc, scope, snapshot, targetFor],
  );

  const navigateBack = useCallback(() => {
    if (!doc || !key) return;
    const previous = snapshot.history.at(-1);
    if (!previous) return;
    request.current += 1;
    try {
      const nextHistory = snapshot.history.slice(0, -1);
      if (previous.docId === doc.id) {
        fileWikiHandoffs.publish(key, nextHistory, previous.heading);
        return;
      }
      if (!previous.target) throw new Error("BB has no native file route for the previous wiki note");
      fileWikiHandoffs.activate(
        fileWikiHandoffs.key(scope, previous.docId),
        nextHistory,
        previous.heading,
        previous.target,
        openFile,
        "BB declined to open the previous wiki note",
      );
      // Back consumes this tab's handoff. If the user later opens it directly,
      // it must not resurrect the chain that was just traversed.
      fileWikiHandoffs.clear(key);
    } catch (cause) {
      onError(cause);
    }
  }, [doc, key, onError, openFile, scope, snapshot.history]);

  return {
    headingRequest: { heading: snapshot.heading, nonce: snapshot.revision },
    canNavigateBack: snapshot.history.length > 0,
    openWiki,
    navigateBack,
  };
}

/**
 * Document history on the standalone Doc Review page, which owns its viewer.
 * Invalidate pending resolutions when the page switches to another document.
 */
export function useWikiNavigation({
  doc,
  setDoc,
  resetKey,
  onError,
}: {
  doc: ReviewDoc | null;
  setDoc: Dispatch<SetStateAction<ReviewDoc | null>>;
  resetKey: string | null;
  onError: (cause: unknown) => void;
}) {
  const rpc = useReviewRpc();
  const [history, setHistory] = useState<ReviewLocation[]>([]);
  const [headingRequest, setHeadingRequest] = useState({ heading: null as string | null, nonce: 0 });
  const request = useRef(0);

  useEffect(() => {
    request.current += 1;
    setHistory([]);
    setHeadingRequest((current) => ({ heading: null, nonce: current.nonce + 1 }));
  }, [resetKey]);

  const openWiki = useCallback(
    async (target: string, heading: string | null) => {
      if (!doc) return;
      const serial = ++request.current;
      try {
        const result = await rpc.call("wiki.open", { docId: doc.id, target });
        if (serial !== request.current) return;
        const next = pushReviewLocation(history, { doc, heading: headingRequest.heading }, result.doc, heading);
        setHistory(next.history);
        setDoc(next.current.doc);
        setHeadingRequest((current) => ({ heading: next.current.heading, nonce: current.nonce + 1 }));
      } catch (cause) {
        if (serial === request.current) onError(cause);
      }
    },
    [doc, headingRequest.heading, history, onError, rpc, setDoc],
  );

  const navigateBack = useCallback(() => {
    if (!doc || history.length === 0) return;
    request.current += 1;
    const previous = popReviewLocation(history, { doc, heading: headingRequest.heading });
    setHistory(previous.history);
    setDoc(previous.current.doc);
    setHeadingRequest((current) => ({ heading: previous.current.heading, nonce: current.nonce + 1 }));
  }, [doc, headingRequest.heading, history, setDoc]);

  return {
    headingRequest,
    canNavigateBack: history.length > 0,
    openWiki,
    navigateBack,
  };
}
