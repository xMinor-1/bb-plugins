import { useCallback, useEffect, useRef, useState } from "react";
import {
  useBbNavigate,
  useComposer,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Icon } from "@/components/ui/icon";
import { defineMessages, useLang } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import type { PendingDictation, rpcContract } from "../contract";
import { PANEL_PATH } from "../src/shared/paths";

const messages = defineMessages(
  {
    running: (done: number, total: number) => total > 1
      ? `Transcribing recording (${done} of ${total})… Text will appear here automatically`
      : "Transcribing recording… Text will appear here automatically",
    ready: "Transcript ready",
    insert: "Insert here",
    copy: "Copy",
    copied: "Copied",
    copyFailed: "Could not copy",
    insertFailed: "Could not insert the transcript. Open History to recover it.",
    dismiss: "Dismiss",
    dismissFailed: "Could not dismiss",
    failed: "Could not transcribe recording, audio saved",
    retry: "Retry",
    retryFailed: "Could not retry",
    history: "History",
  },
  {
    running: (done, total) => total > 1
      ? `Распознаю запись (${done} из ${total})… Текст вставится в чат сам`
      : "Распознаю запись… Текст вставится в чат сам",
    ready: "Расшифровка готова",
    insert: "Вставить сюда",
    copy: "Копировать",
    copied: "Скопировано",
    copyFailed: "Не удалось скопировать",
    insertFailed: "Не удалось вставить текст. Расшифровка доступна в истории.",
    dismiss: "Закрыть",
    dismissFailed: "Не удалось закрыть",
    failed: "Не удалось распознать запись, аудио сохранено",
    retry: "Повторить",
    retryFailed: "Не удалось повторить",
    history: "История",
  },
);

const CLIENT_ID_KEY = "voice-ink.dictation.clientId";
const HEARTBEAT_MS = 30_000;

function tabClientId(): string {
  const generate = () => crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join("-");
  try {
    const saved = sessionStorage.getItem(CLIENT_ID_KEY);
    if (saved && saved.length <= 200) return saved;
    const id = generate();
    sessionStorage.setItem(CLIENT_ID_KEY, id);
    return id;
  } catch {
    return generate();
  }
}

// Several composers can coexist in one tab. Keep one heartbeat until the
// last banner unmounts so closing one editor does not unregister the rest.
let presence: { count: number; stop: () => void } | null = null;
const clientId = tabClientId();

function watchPresence(rpc: ReturnType<typeof useRpc<typeof rpcContract>>) {
  if (!presence) {
    let pageHidden = false;
    const heartbeat = () => {
      if (!pageHidden) void rpc.call("dictation_heartbeat", { clientId }).catch(() => {});
    };
    const unregister = () => {
      if (!pageHidden) void rpc.call("dictation_unregister", { clientId }).catch(() => {});
      pageHidden = true;
    };
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      pageHidden = false;
      heartbeat();
    };
    const onPageShow = () => {
      if (pageHidden) onVisible();
    };
    const timer = window.setInterval(heartbeat, HEARTBEAT_MS);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pagehide", unregister);
    window.addEventListener("pageshow", onPageShow);
    presence = {
      count: 0,
      stop() {
        window.clearInterval(timer);
        document.removeEventListener("visibilitychange", onVisible);
        window.removeEventListener("pagehide", unregister);
        window.removeEventListener("pageshow", onPageShow);
        unregister();
      },
    };
  }
  presence.count++;
  return () => {
    if (presence && --presence.count === 0) {
      presence.stop();
      presence = null;
    }
  };
}

// Draft keys survive navigation within this tab. A finished recording first
// seen after a reload needs an explicit destination.
const targetByEntry = new Map<string, string>();
const actionClass = "shrink-0 cursor-pointer rounded px-1.5 py-1 text-foreground hover:bg-state-hover disabled:opacity-50";

export function appendTranscript(composer: ReturnType<typeof useComposer>, text: string) {
  composer.replace((current) => {
    const head = current.text.trimEnd();
    if (head === "") return { text, mentions: [] };
    return {
      text: `${head} ${text}`,
      mentions: current.mentions.filter((mention) => mention.to <= head.length),
    };
  });
}

export function DictationBanner() {
  const composer = useComposer();
  const rpc = useRpc<typeof rpcContract>();
  const connection = useRealtimeConnectionState();
  const navigate = useBbNavigate();
  const t = messages[useLang()];
  const [items, setItems] = useState<PendingDictation[]>([]);
  const attempts = useRef(new Set<string>());
  const retrying = useRef(new Set<string>());
  const sequence = useRef(0);

  const update = useCallback((next: PendingDictation[]) => {
    sequence.current++;
    const ids = new Set(next.map((item) => item.id));
    for (const id of targetByEntry.keys()) if (!ids.has(id)) targetByEntry.delete(id);
    for (const item of next) {
      if (item.status === "running" && !targetByEntry.has(item.id) && document.hasFocus()) {
        targetByEntry.set(item.id, composer.key);
      }
    }
    setItems(next);
  }, [composer.key]);

  useRealtime("dictation-state", (payload) => {
    const next = (payload as { items?: PendingDictation[] } | null)?.items;
    if (Array.isArray(next)) update(next);
  });

  useEffect(() => {
    if (connection !== "connected") return;
    const before = sequence.current;
    let live = true;
    void rpc.call("dictation_register", { clientId, composerKey: composer.key }).then((result) => {
      if (live && before === sequence.current) update(result.items);
    }).catch(() => {});
    return () => { live = false; };
  }, [composer.key, connection, rpc, update]);

  useEffect(() => watchPresence(rpc), [rpc]);

  const claim = useCallback(async (entryId: string, action: "insert" | "dismiss") => {
    if (attempts.current.has(entryId)) return;
    attempts.current.add(entryId);
    try {
      const result = await rpc.call("dictation_claim", { entryId, action });
      if (result.claimed && result.text) appendTranscript(composer, result.text);
      targetByEntry.delete(entryId);
      setItems((current) => current.filter((entry) => entry.id !== entryId));
    } catch {
      targetByEntry.delete(entryId);
      toast.error(action === "insert" ? t.insertFailed : t.dismissFailed);
    } finally {
      attempts.current.delete(entryId);
    }
  }, [composer, rpc, t]);

  useEffect(() => {
    if (composer.isSubmitting || connection !== "connected") return;
    for (const entry of items) {
      if (entry.status === "done" && targetByEntry.get(entry.id) === composer.key) {
        void claim(entry.id, "insert");
      }
    }
  }, [claim, composer.key, composer.isSubmitting, connection, items]);

  async function retry(id: string) {
    if (retrying.current.has(id)) return;
    retrying.current.add(id);
    targetByEntry.set(id, composer.key);
    try {
      const result = await rpc.call("history_retry", { id });
      if (!result.ok) throw new Error(result.message);
    } catch {
      targetByEntry.delete(id);
      toast.error(t.retryFailed);
    } finally {
      retrying.current.delete(id);
    }
  }

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t.copied);
    } catch {
      toast.error(t.copyFailed);
    }
  }

  if (items.length === 0) return null;
  return (
    <div aria-live="polite" className="max-h-32 overflow-y-auto text-xs text-muted-foreground">
      {items.map((entry) => (
        <div className="flex flex-wrap items-center gap-1 px-2 py-1" key={entry.id}>
          {entry.status === "running" ? (
            <>
              <Icon aria-hidden className="size-3 shrink-0 animate-spin motion-reduce:animate-none" name="Loading" />
              <span className="flex-1">{t.running(entry.piecesDone, entry.piecesTotal)}</span>
            </>
          ) : (
            <>
              <span className="mr-auto">{entry.status === "done" ? t.ready : t.failed}</span>
              {entry.status === "done" ? (
                <>
                  <button className={actionClass} disabled={composer.isSubmitting} onClick={() => void claim(entry.id, "insert")} type="button">{t.insert}</button>
                  <button className={actionClass} onClick={() => void copy(entry.text)} type="button">{t.copy}</button>
                </>
              ) : (
                <>
                  <button className={actionClass} onClick={() => void retry(entry.id)} type="button">{t.retry}</button>
                  <button className={actionClass} onClick={() => navigate.toPluginPanel(PANEL_PATH, { subPath: entry.id })} type="button">{t.history}</button>
                </>
              )}
              <button aria-label={t.dismiss} className={cn(actionClass, "text-base leading-none")} onClick={() => void claim(entry.id, "dismiss")} type="button">×</button>
            </>
          )}
        </div>
      ))}
    </div>
  );
}
