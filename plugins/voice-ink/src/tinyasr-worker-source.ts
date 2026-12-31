interface TinyAsrWord {
  text: string;
  join?: boolean;
  start?: number;
  end?: number;
}

export function joinTinyAsrWords(words: readonly TinyAsrWord[]): string {
  return appendWords("", words).trim();
}

/** Preserve trailing newlines between batches and trim only the displayed text. */
function appendWords(text: string, words: readonly TinyAsrWord[]): string {
  for (const word of words) {
    const newline = word.text === "\n" || word.text === "\n\n";
    if (text && !newline && !text.endsWith("\n") && word.join !== true) text += " ";
    text += word.text;
  }
  return text;
}

// bb ships a single host.js. The worker must not depend on sibling files.
export const TINYASR_WORKER_SOURCE = String.raw`
const { parentPort } = require("node:worker_threads");
const { readFileSync } = require("node:fs");
const { gunzipSync } = require("node:zlib");
const append = ${appendWords.toString()};
const CHUNK = 80_000;
const ERROR_SIZE = 512;
const MAX_UNPACK_BYTES = 256 * 1024 * 1024;
let api;
let model;
let lid = 0;
let languages;

function readModel(path) {
  const bytes = readFileSync(path);
  return bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes, { maxOutputLength: MAX_UNPACK_BYTES }) : bytes;
}

// Every allocation and every recognition step can detach the previous buffer.
function mem() {
  return new Uint8Array(api.memory.buffer);
}

function readStr(ptr) {
  if (!ptr) return "";
  const bytes = mem();
  const end = bytes.indexOf(0, ptr);
  if (end < 0) throw new Error("Unterminated string from tinyasr");
  return Buffer.from(bytes.buffer, ptr, end - ptr).toString("utf8");
}

// Scope temporary input, output and error buffers to one synchronous operation.
// Models copy their inputs. Returned strings belong to the model or file.
function withBuffers(run, forLid = false) {
  const allocate = forLid ? api.tinylid_alloc : api.tinyasr_alloc;
  const release = forLid ? api.tinylid_dealloc : api.tinyasr_dealloc;
  const buffers = [];
  function alloc(size) {
    const ptr = allocate(size);
    if (!ptr) throw new Error("Could not allocate tinyasr memory");
    buffers.push([ptr, size]);
    return ptr;
  }
  function copy(bytes) {
    const ptr = alloc(bytes.byteLength);
    mem().set(bytes, ptr);
    return ptr;
  }
  function cstr(text) {
    return copy(Buffer.from(text + "\0", "utf8"));
  }
  try {
    return run({ alloc, copy, cstr });
  } finally {
    for (const [ptr, size] of buffers.reverse()) release(ptr, size);
  }
}

function load(paths) {
  const relaxedBytes = readFileSync(paths.wasm);
  const relaxed = WebAssembly.validate(relaxedBytes);
  const module = new WebAssembly.Module(relaxed ? relaxedBytes : readFileSync(paths.wasmFallback));
  api = new WebAssembly.Instance(module, { env: { now: () => performance.now() / 1000 } }).exports;
  const vad = readModel(paths.vad);
  withBuffers(({ alloc, copy }) => {
    const bytes = readModel(paths.model);
    const err = alloc(ERROR_SIZE);
    model = api.tinyasr_load(copy(bytes), bytes.length, copy(vad), vad.length, err, ERROR_SIZE);
    if (!model) throw new Error(readStr(err) || "Could not load tinyasr");
  });
  languages = Array.from({ length: api.tinyasr_lang_count(model) }, (_, i) => readStr(api.tinyasr_lang(model, i)));
  if (paths.para) {
    withBuffers(({ alloc, copy }) => {
      const bytes = readModel(paths.para);
      const err = alloc(ERROR_SIZE);
      if (api.tinyasr_set_para(model, copy(bytes), bytes.length, err, ERROR_SIZE) !== 1) {
        throw new Error(readStr(err) || "Could not load the paragraph model");
      }
    });
  }
  if (paths.lid && api.tinylid_load?.length === 2 && api.tinylid_set_vad?.length === 3 && api.tinylid_detect?.length === 7) {
    withBuffers(({ copy }) => {
      const bytes = readModel(paths.lid);
      lid = api.tinylid_load(copy(bytes), bytes.length);
      if (!lid || api.tinylid_set_vad(lid, copy(vad), vad.length) !== 0) {
        throw new Error("Could not load tinylid with Silero VAD");
      }
    }, true);
  }
  parentPort.postMessage({ type: "ready", variant: relaxed ? "relaxed" : "simd", languages });
}

function detect(pcm) {
  if (!lid) return "ru";
  return withBuffers(({ alloc, cstr }) => {
    // tinylid uses the first 30 seconds of speech. Its API recommends a minute of input.
    const samples = pcm.subarray(0, 60 * 16_000);
    const audio = alloc(samples.byteLength);
    const candidates = cstr("en,ru");
    const out = alloc(32);
    new Float32Array(api.memory.buffer, audio, samples.length).set(samples);
    const result = api.tinylid_detect(lid, audio, samples.length, candidates, out, 32, 0);
    return result === 1 ? readStr(out) : "ru";
  }, true);
}

function recognize({ pcm, language, context }) {
  const lang = language && language !== "auto" ? language.toLowerCase() : detect(pcm);
  if (!languages.includes(lang)) {
    parentPort.postMessage({ type: "unsupported", message: "Unsupported tinyasr language: " + lang });
    return;
  }
  const file = withBuffers(({ alloc, cstr }) => {
    const err = alloc(ERROR_SIZE);
    const f = api.tinyasr_file_new(model, cstr(lang), 4, err, ERROR_SIZE);
    if (!f) throw new Error(readStr(err) || "Could not start tinyasr recognition");
    return f;
  });
  try {
    if (context) withBuffers(({ cstr }) => api.tinyasr_file_set_context(file, cstr(context), 0, 0, 0));
    const piecesTotal = Math.ceil(pcm.length / CHUNK);
    let text = "";
    function drain() {
      for (;;) {
        const ptr = api.tinyasr_file_next(file);
        if (!ptr) break;
        text = append(text, JSON.parse(readStr(ptr)));
      }
    }
    withBuffers(({ alloc }) => {
      const ptr = alloc(CHUNK * Float32Array.BYTES_PER_ELEMENT);
      for (let offset = 0; offset < pcm.length; offset += CHUNK) {
        const chunk = pcm.subarray(offset, offset + CHUNK);
        new Float32Array(api.memory.buffer, ptr, chunk.length).set(chunk);
        api.tinyasr_file_push(file, ptr, chunk.length);
        drain();
        parentPort.postMessage({
          type: "progress", piecesDone: offset / CHUNK + 1, piecesTotal, partialText: text.trim(),
        });
      }
    });
    api.tinyasr_file_finish(file);
    drain();
    return text.trim();
  } finally {
    api.tinyasr_file_free(file);
  }
}

parentPort.on("message", (request) => {
  if (request.type === "load") load(request.paths);
  else {
    const text = recognize(request);
    if (text !== undefined) parentPort.postMessage({ type: "result", text });
  }
});
`;
