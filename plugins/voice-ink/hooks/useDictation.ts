// Dictation as the button sees it: press to listen, press again to finish.
//
// Segments are recognized in parallel but committed in order, so the draft
// reads the way it was spoken even when a later segment comes back first.
import { useCallback, useRef, useState } from "react";
import { startDictation, toBase64, type DictationSession } from "../lib/dictation";
import { describeError, describeFailure, droppedText } from "../lib/failures";
import { defineMessages, messagesNow } from "../lib/i18n";
import type { TranscriptionResult } from "@/contract";

export type DictationStatus = "idle" | "listening" | "finishing" | "error";

interface UseDictationOptions {
  transcribe(input: { audioBase64: string; mimeType: string }): Promise<TranscriptionResult>;
  /** Append recognized text to wherever it belongs. */
  onText(text: string): void;
  /** A failure, already worded in the interface language. */
  onError(message: string): void;
  /** Called once per session so the model can load while the user talks. */
  warmUp(): void;
}

/** A segment that has not come back by then is treated as lost, not awaited forever. */
const SEGMENT_TIMEOUT_MS = 600_000;
const messages = defineMessages(
  { disconnected: "Microphone disconnected. Dictation stopped." },
  { disconnected: "Микрофон отключён. Диктовка остановлена." },
);

export function withTimeout<T>(work: Promise<T>, ms: number, onTimeout: () => T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => resolve(onTimeout()), ms);
    void work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

interface OrderedCommitter {
  next: number;
  ready: Map<number, string>;
}

export function useDictation(options: UseDictationOptions) {
  const [status, setStatus] = useState<DictationStatus>("idle");
  const [level, setLevel] = useState(0);
  const [pending, setPending] = useState(0);
  const sessionRef = useRef<Promise<DictationSession> | null>(null);
  const orderRef = useRef<OrderedCommitter>({ next: 0, ready: new Map() });
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const commit = useCallback((index: number, text: string) => {
    const order = orderRef.current;
    order.ready.set(index, text);
    while (order.ready.has(order.next)) {
      const value = order.ready.get(order.next) ?? "";
      order.ready.delete(order.next);
      order.next += 1;
      if (value.trim() !== "") optionsRef.current.onText(value.trim());
    }
  }, []);

  const start = useCallback(async () => {
    if (sessionRef.current !== null) return;
    const order: OrderedCommitter = { next: 0, ready: new Map() };
    orderRef.current = order;
    const current = () => orderRef.current === order;
    setStatus("listening");
    setPending(0);
    optionsRef.current.warmUp();

    try {
      sessionRef.current = startDictation({
        onLevel: (value) => { if (current()) setLevel(value); },
        onError: (message) => { if (current()) optionsRef.current.onError(message); },
        onTrackEnded: () => {
          if (!current()) return;
          sessionRef.current = null;
          setStatus("idle");
          setLevel(0);
          optionsRef.current.onError(messagesNow(messages).disconnected);
        },
        onSegment: ({ index, wav }) => {
          if (!current()) return;
          setPending((count) => count + 1);
          const input = { audioBase64: toBase64(wav), mimeType: "audio/wav" };
          const recognize = async () => {
            for (let attempt = 0; attempt < 2 && current(); attempt++) {
              let result: TranscriptionResult;
              try {
                result = await withTimeout<TranscriptionResult>(
                  optionsRef.current.transcribe(input),
                  SEGMENT_TIMEOUT_MS,
                  () => ({ ok: false, code: "dropped", message: droppedText() }),
                );
              } catch (error) {
                if (attempt === 0) continue;
                throw error;
              }
              if (!current()) return;
              if (result.ok) {
                commit(index, result.text);
                return;
              }
              if (attempt === 1) throw new Error(describeFailure(result.code, result.message));
            }
          };
          void recognize().catch((error: unknown) => {
            if (!current()) return;
            commit(index, "");
            optionsRef.current.onError(describeError(error));
          }).finally(() => {
            if (current()) setPending((count) => Math.max(0, count - 1));
          });
        },
      });
      await sessionRef.current;
    } catch (error) {
      if (!current()) return;
      sessionRef.current = null;
      setStatus("error");
      optionsRef.current.onError(describeError(error));
    }
  }, [commit]);

  const stop = useCallback(async () => {
    const session = sessionRef.current;
    if (session === null) return;
    setStatus("finishing");
    setLevel(0);
    const opened = await session.catch(() => null);
    if (!opened || sessionRef.current !== session) return;
    await opened.stop();
    if (sessionRef.current !== session) return;
    sessionRef.current = null;
    setStatus("idle");
  }, []);

  const cancel = useCallback(async () => {
    const session = sessionRef.current;
    sessionRef.current = null;
    orderRef.current = { next: 0, ready: new Map() };
    setPending(0);
    setLevel(0);
    setStatus("idle");
    const opened = await session?.catch(() => null);
    await opened?.cancel();
  }, []);

  return { status, level, pending, start, stop, cancel };
}
